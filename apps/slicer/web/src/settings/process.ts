import type { EngineChoices } from "../availability/preferences";
import type { Setting as Scalar } from "../import/settings";
import type { EditorPlateId } from "../open/editor-document";
import type { ProcessEdit, ProcessProjection, ProcessScope } from "../open/editor-process";
import type { OpenModel } from "../open/open-model";
import type { PartRef } from "../open/part-membership";
import type { Field, ReviewedBindings, SettingQuery, Site } from "./intent";
import { reviewBrowser } from "./resolve";
import { rejectSetting } from "./review";

type Review = Extract<Awaited<ReturnType<typeof reviewBrowser>>, { status: "ready" }>;
type Inspect = (plate: EditorPlateId, projection: ProcessProjection) => ReturnType<typeof reviewBrowser>;
const stale = { status: "refused", reason: "stale" } as const;

function scopeReview(review: Review, current: () => boolean, id?: string) {
  return {
    resolve(query: SettingQuery) {
      if (!current()) return rejectSetting(query, "stale");
      if (query.site.scope !== "process") return rejectSetting(query, "scope");
      return id === undefined ? review.resolve(query) : review.resolve({ ...query, site: { scope: "local", id } });
    },
  };
}

function resolveNative(review: Review, at: ProcessScope, key: string) {
  const site: Site = at.scope === "part" ? { scope: "local", id: at.part.id } : { scope: "process" };
  return review.resolve({ site, field: { native: key } });
}

// Only plates with their own process or local values can introduce further dependencies.
function dependentPlate(model: OpenModel, id: EditorPlateId) {
  const overrides = model.plans.read(id)?.overrides;
  if (overrides && (Object.keys(overrides.process).length || Object.keys(overrides.local).length)) {
    return overrides.process;
  }
  return undefined;
}

// Even a reset of the last local value needs a freshly verified target and binding.
function partProblem(checked: Review, edit: ProcessEdit) {
  if (edit.scope !== "part") return;
  const target = checked.localTarget(edit.part.id);
  if (target.status === "refused") return target;
  const answer = resolveNative(checked, edit, edit.key);
  if (answer.status === "refused") return answer;
  return undefined;
}

async function validateChange(model: OpenModel, edit: ProcessEdit, inspect: Inspect, current: () => boolean) {
  const { plans } = model;
  const staged = plans.stageProcess(edit);
  if (!staged) return { status: "refused", reason: "invalid" } as const;
  // A Global edit must work on its own, even when the anchor plate masks it.
  const checked = await inspect(edit.plate, staged.projection);
  if (checked.status === "refused") return checked;
  const currentReview = () => current() && checked.current();
  const problem =
    edit.scope === "global" ? await checkDependents(model, staged, inspect, currentReview) : partProblem(checked, edit);
  if (problem) return problem;
  if (!currentReview() || !staged()) return stale;
  return { status: "changed" } as const;
}

async function checkDependents(
  model: OpenModel,
  staged: NonNullable<ReturnType<OpenModel["plans"]["stageProcess"]>>,
  inspect: Inspect,
  current: () => boolean,
) {
  const checks: (() => boolean)[] = [];
  for (const id of staged.affected) {
    if (!current()) return stale;
    const plate = dependentPlate(model, id);
    if (!plate) continue;
    const result = await inspect(id, { global: staged.projection.global, plate });
    if (result.status === "refused") return result;
    checks.push(result.current);
  }
  return checks.every((valid) => valid()) ? undefined : stale;
}

/** Inspect process inheritance for one exact browser selection. Each successful change consumes the review. */
export async function reviewProcess(
  model: OpenModel,
  plate: EditorPlateId,
  choices: EngineChoices,
  cancel: AbortSignal,
  bindings?: ReviewedBindings,
) {
  // Source-only changes and masked Global edits leave the plate's slice revision intact.
  const stamp = model.editStamp;
  const target = { location: "browser", choices, ...(bindings && { bindings: structuredClone(bindings) }) } as const;
  const inspect = (id: EditorPlateId, projection?: ProcessProjection) =>
    reviewBrowser(model, id, target, cancel, projection);
  const selected = await inspect(plate);
  if (selected.status === "refused") return selected;
  const values = model.plans.process(plate);
  if (!values || stamp !== model.editStamp) return stale;
  const global = Object.keys(values.plate).length
    ? await inspect(plate, { global: values.global, plate: null })
    : selected;
  if (global.status === "refused") return global;
  const current = () => stamp === model.editStamp && selected.current() && global.current();
  if (!current()) return stale;
  const fields: readonly Field[] = selected.fields.filter(({ rule }) => rule.scope === "process");
  const engine = { selection: selected.selection, settings: fields.map(({ rule }) => rule) };
  const change = async (at: ProcessScope, key: string, value: Scalar | null) => {
    if (!current()) return stale;
    const review = at.scope === "global" ? global : selected;
    const setting = resolveNative(review, at, key);
    if (setting.status === "refused") return setting;
    if (bindings && !setting.field.binding) return { status: "refused", reason: "unsupported" } as const;
    return validateChange(model, { plate, ...at, key, value, target: engine }, inspect, current);
  };
  return {
    status: "ready",
    fields: structuredClone(fields),
    current,
    global: scopeReview(global, current),
    plate: scopeReview(selected, current),
    change: (scope: "global" | "plate", key: string, value: Scalar | null) => change({ scope }, key, value),
    part(ref: PartRef) {
      if (!current()) return stale;
      const part = model.parts.processTarget(plate, ref);
      if (!part) return { status: "refused", reason: "scope" } as const;
      const reviewed = selected.localTarget(part.id);
      if (reviewed.status === "refused") return reviewed;
      const local: readonly Field[] = fields.filter(({ binding }) => binding?.local === true);
      if (!local.length) return { status: "refused", reason: "unsupported" } as const;
      return {
        status: "ready",
        fields: structuredClone(local),
        ...scopeReview(selected, current, part.id),
        hasRegionOverride: (key: string) => current() && reviewed.hasRegionOverride(key),
        change: (key: string, value: Scalar | null) => change({ scope: "part", part }, key, value),
      } as const;
    },
  } as const;
}
