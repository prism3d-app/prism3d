import type { Setting } from "../import/settings";
import { isPartKey } from "../open/draft-parts";
import type { EditorPlateId } from "../open/editor-document";
import type { OpenModel } from "../open/open-model";
import type { PartRef } from "../open/part-membership";
import type { Overrides } from "../open/plate-input";
import { draftFields } from "./draft-fields";
import { matches, type SettingQuery } from "./intent";
import { profileValues } from "./profile-values";
import { rejectSetting, resolveValue } from "./review";

type Values = Overrides["process"];
type Scope = "global" | "plate";

function inspect(current: () => boolean, defaults: Values, global: Values, plate: Values = {}, part: Values = {}) {
  const chain = [
    { source: "part", values: part },
    { source: "plate", values: plate },
    { source: "global", values: global },
    { source: "profile", values: defaults },
  ] as const;
  return {
    resolve(query: SettingQuery) {
      if (!current()) return rejectSetting(query, "stale");
      if (query.site.scope !== "process") return rejectSetting(query, "scope");
      const field = draftFields.find((candidate) => matches(candidate, query));
      return field ? resolveValue(chain, field, query) : rejectSetting(query, "unsupported");
    },
  };
}

/** An edit targets only this document revision. No host, grant, or engine is consulted. */
export function reviewDraft(model: OpenModel, id: EditorPlateId) {
  const values = model.plans.draft(id);
  if (!values || model.plans.read(id)?.selection) return;
  const profile = profileValues(model.physicalTarget, model.printSetup);
  if (!profile) return;
  const { defaults } = profile;
  const stamp = model.editStamp;
  const current = () => stamp === model.editStamp && !model.signal.aborted;
  const change = async (scope: Scope | PartRef, key: string, value: Setting | null) => {
    if (!current()) return { status: "refused", reason: "stale" } as const;
    const result = model.plans.changeDraft(id, scope, key, value);
    return result === "changed" ? ({ status: "changed" } as const) : ({ status: "refused", reason: result } as const);
  };
  return {
    profile,
    fields: draftFields,
    current,
    global: inspect(current, defaults, values.global),
    plate: inspect(current, defaults, values.global, values.plate),
    change,
    part(ref: PartRef) {
      const local = current() && model.plans.draftPart(id, ref);
      if (!local) return { status: "refused", reason: "scope" } as const;
      return {
        status: "ready",
        fields: draftFields.filter((field) => isPartKey(field.rule.key)),
        ...inspect(current, defaults, values.global, values.plate, local),
        hasRegionOverride: () => false,
        change: (key: string, value: Setting | null) => change(ref, key, value),
      } as const;
    },
  };
}
