import type { BrowserSelection } from "@prism3d/shared/runtime";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import type { EngineChoices } from "../availability/preferences";
import { resolveSelectionGrant } from "../local/jobs";
import { describeLocal } from "../local/plate";
import type { EditorPlateId } from "../open/editor-document";
import { selectionKey } from "../open/editor-plan";
import type { ProcessProjection } from "../open/editor-process";
import type { ProfileRequest } from "../open/editor-profile";
import type { OpenModel } from "../open/open-model";
import type { Overrides } from "../open/plate-input";
import type { ProfileOffer } from "../profiles/offers";
import { reviewDraft } from "./draft-process";

type Choices = Extract<EngineChoices, { status: "ready" }>;
type Access = Extract<Awaited<ReturnType<typeof authorize>>, { status: "ready" }>;
type Result =
  | { readonly status: "changed" }
  | { readonly status: "validated" }
  | { readonly status: "refused"; readonly reason: string };

function refused(reason: string) {
  return { status: "refused", reason } as const;
}

async function authorize(model: OpenModel, choices: Choices, selection: BrowserSelection) {
  const resolve = () => resolveSelectionGrant(model, selection, choices);
  const access = resolve();
  if (access.status === "refused") return access;
  const { grant, lifetime } = access;
  const authority = grant.lifetime;
  const metadata = JSON.stringify(grant.engine);
  const entry = await describeLocal(grant.engine);
  if (entry.status === "refused") return entry;
  if (selectionKey(entry.selection) !== selectionKey(selection)) return refused("selection");
  const current = () => {
    const latest = resolve();
    return (
      !lifetime.aborted &&
      latest.status === "ready" &&
      latest.grant.lifetime === authority &&
      JSON.stringify(latest.grant.engine) === metadata
    );
  };
  return { status: "ready", entry, grant, lifetime, current } as const;
}

// The SDK checks ranges, choices and dependencies in the destination. It cannot tell whether
// the source used the same native key for a different type or unit.
function compatibleFields(
  from: readonly Setting[],
  to: readonly Setting[],
  values: Overrides,
  global: Overrides["process"],
) {
  function compatible(scope: Setting["scope"], edits: Overrides["process"]) {
    return Object.keys(edits).every((key) => {
      const matches = (field: Setting) => field.scope === scope && field.key === key;
      const a = from.find(matches);
      const b = to.find(matches);
      if (!a || !b || a.type !== b.type) return false;
      return a.type !== "number" || (b.type === "number" && a.unit === b.unit);
    });
  }
  return (
    compatible("machine", values.machine) &&
    values.filaments.every((slot) => compatible("filament", slot)) &&
    [global, values.process, ...Object.values(values.local)].every((row) => compatible("process", row))
  );
}

function previousProfile(model: OpenModel, plate: EditorPlateId, mode: ProfileRequest["mode"]) {
  if (mode === "restore") return;
  const before = model.plans.read(plate);
  if (!before?.selection || !before.overrides) return;
  const global = mode === "keep" ? model.plans.process(plate)?.global : undefined;
  return { selection: before.selection, overrides: before.overrides, global: global ?? {} };
}

async function origin(
  model: OpenModel,
  plate: EditorPlateId,
  choices: Choices,
  mode: ProfileRequest["mode"],
  target: Access,
) {
  const before = previousProfile(model, plate, mode);
  if (!before) return;
  if (selectionKey(before.selection) === selectionKey(target.entry.selection)) return target;
  if (before.selection.distributionId !== target.entry.selection.distributionId) return;
  const source = await authorize(model, choices, before.selection);
  if (source.status === "refused") return source;
  if (source.entry.nativeContext !== target.entry.nativeContext) return;
  if (!compatibleFields(source.entry.settings, target.entry.settings, before.overrides, before.global))
    return refused("incompatible");
  return source;
}

async function validate(
  target: Access,
  model: OpenModel,
  plate: EditorPlateId,
  choices: Choices,
  projection: ProcessProjection,
  cancel: AbortSignal,
) {
  const { grant, lifetime, entry } = target;
  const options = {
    lifetime,
    cancel,
    availability: choices.availability,
    source: grant.source,
    timeoutMs: grant.timeoutMs,
  };
  const inspect = (candidate: ProcessProjection) =>
    entry.review(model.plans, plate, { ...options, projection: candidate });
  // A plate exception must not hide an invalid personal value or enable a Global dependency.
  const full = await inspect(projection);
  if (full.status === "refused") return full;
  if (!Object.keys(projection.plate ?? {}).length) return full;
  const global = await inspect({ ...projection, plate: null });
  if (global.status === "refused") return global;
  return { status: "ready", current: () => full.current() && global.current() } as const;
}

function validScopes(request: ProfileRequest) {
  if (request.global !== undefined && request.mode !== "profile") return false;
  if (request.mode !== "restore") return !request.translated && !request.revalidate;
  return !request.revalidate || (!request.translated && !request.materials);
}

function invalidRequest(model: OpenModel, plate: EditorPlateId, request: ProfileRequest, cancel: AbortSignal) {
  if (cancel.aborted) return refused("cancelled");
  if (!request.selection || !model.plans.untilEdited(plate)) return refused("selection");
  if (!validScopes(request)) return refused("settings");
  return undefined;
}

/** One explicit plate choice. Neither inspection nor a refusal consumes history or expires existing slices. */
export async function switchProfile(
  model: OpenModel,
  plate: EditorPlateId,
  choices: EngineChoices,
  request: ProfileRequest,
  cancel: AbortSignal,
): Promise<Result> {
  const problem = invalidRequest(model, plate, request, cancel);
  if (problem) return problem;
  if (choices.status !== "ready") return refused("unavailable");
  const stamp = model.editStamp;
  const edit = structuredClone(request);
  const target = await authorize(model, choices, edit.selection);
  if (target.status === "refused") return refused(target.reason);
  const source = await origin(model, plate, choices, edit.mode, target);
  if (source?.status === "refused") return refused(source.reason);
  if (!source && edit.mode === "keep") return refused("incompatible");
  const current = () =>
    stamp === model.editStamp && target.current() && (!source || source === target || source.current());
  return commitProfile(model, plate, choices, edit, cancel, { target, carry: !!source, current });
}

function proposal(model: OpenModel, plate: EditorPlateId, edit: ProfileRequest, target: Access, carry: boolean) {
  const { selection, settings } = target.entry;
  const staged = model.plans.stageProfile({ ...edit, selection, settings, plate, carry });
  if (typeof staged === "function") return { projection: staged.projection, commit: staged };
  if (!edit.revalidate || staged !== "unchanged") return refused(staged ?? "unavailable");
  // Inspect the saved pin in place, with no proposed plan or history entry.
  const projection = model.plans.process(plate);
  return projection ? { projection, commit: undefined } : refused("selection");
}

function compatibleSetup(draft: NonNullable<ReturnType<typeof reviewDraft>>, offer: ProfileOffer) {
  const { match } = draft.profile.base;
  return (
    match.printerId === offer.modelId &&
    match.materialId === offer.materialId &&
    match.nozzleMicrons === offer.native.target.nozzleMicrons &&
    offer.selection.slots === 1
  );
}

/** Stage the same sparse edits as Apply, but resolve the adapter's own inherited values before confirmation. */
export async function previewDestination(
  model: OpenModel,
  plate: EditorPlateId,
  choices: Choices,
  request: ProfileRequest,
  offer: ProfileOffer,
  cancel: AbortSignal,
) {
  const draft = reviewDraft(model, plate);
  if (!draft || !compatibleSetup(draft, offer)) return refused("incompatible");
  const target = await authorize(model, choices, request.selection);
  if (target.status === "refused") return target;
  const staged = proposal(model, plate, request, target, false);
  if ("reason" in staged) return staged;
  const { grant, lifetime, entry } = target;
  const checked = await entry.review(
    model.plans,
    plate,
    {
      lifetime,
      cancel,
      availability: choices.availability,
      source: grant.source,
      timeoutMs: grant.timeoutMs,
      projection: staged.projection,
    },
    offer,
  );
  if (checked.status === "refused") return checked;
  const current = () => draft.current() && target.current() && checked.current();
  if (!current()) return refused("stale");
  return { status: "ready", draft, checked, current } as const;
}

async function commitProfile(
  model: OpenModel,
  plate: EditorPlateId,
  choices: Choices,
  edit: ProfileRequest,
  cancel: AbortSignal,
  { target, carry, current }: { readonly target: Access; readonly carry: boolean; readonly current: () => boolean },
): Promise<Result> {
  if (!current()) return refused("stale");
  const staged = proposal(model, plate, edit, target, carry);
  if ("reason" in staged) return staged;
  const checked = await validate(target, model, plate, choices, staged.projection, cancel);
  if (checked.status === "refused") return refused(checked.reason);
  if (!current() || !checked.current()) return refused("stale");
  if (!staged.commit) return { status: "validated" };
  return staged.commit() ? { status: "changed" } : refused("stale");
}
