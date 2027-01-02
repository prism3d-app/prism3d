import type { Setting } from "../import/settings";
import type { EditorPlateId } from "../open/editor-document";
import type { ProfileRequest } from "../open/editor-profile";
import type { OpenModel } from "../open/open-model";
import type { Overrides } from "../open/plate-input";
import type { ProfileOffer } from "../profiles/offers";
import { accepts, describeFields, encode, type Field } from "./intent";
import { draftIntents, foreignIntents, nativeIntents, type ScopedIntent } from "./source-intent";

type Translation = NonNullable<ProfileRequest["translated"]>;
type Value = { readonly key: string; readonly value: Setting };

export type Comparison = ScopedIntent &
  (
    | { readonly outcome: "mapped"; readonly target: Value }
    | { readonly outcome: "existing"; readonly target: Value; readonly existing: Setting | null }
    | { readonly outcome: "unsupported" | "mode" | "invalid" | "ambiguous"; readonly target?: never }
  );

function matchingFields(row: ScopedIntent, fields: readonly Field[]) {
  return fields.filter(
    ({ binding }) => binding?.scope === "process" && binding.meaning === row.meaning && binding.role === row.role,
  );
}

function permitsScope(row: ScopedIntent, field: Field) {
  return !row.id || field.binding?.local === true;
}

function compatible(row: ScopedIntent, fields: readonly Field[]): Comparison {
  if (!row.value) return { ...row, outcome: row.meaning ? "invalid" : "unsupported" };
  const matches = matchingFields(row, fields);
  const [field] = matches;
  if (!field || !permitsScope(row, field)) return { ...row, outcome: "unsupported" };
  if (matches.length !== 1) return { ...row, outcome: "ambiguous" };
  const value = encode(field, row.value);
  if (value === undefined) return { ...row, outcome: "mode" };
  if (!accepts(field.rule, value)) return { ...row, outcome: "invalid" };
  return { ...row, outcome: "mapped", target: { key: field.rule.key, value } };
}

function identity(row: ScopedIntent) {
  return JSON.stringify([row.scope, row.id, row.meaning, row.role]);
}

function distinct(rows: readonly ScopedIntent[], fields: readonly Field[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    const key = identity(row);
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return rows.map(
    (row): Comparison =>
      row.meaning && duplicates.has(identity(row)) ? { ...row, outcome: "ambiguous" } : compatible(row, fields),
  );
}

/** Translate only reviewed, one-to-one meanings. A rejected volume must never become a part override. */
export function translate(rows: readonly ScopedIntent[], offer: ProfileOffer, existingGlobal?: Overrides["process"]) {
  const fields = describeFields(offer.rules ?? [], offer.fields);
  const global: Record<string, Setting> = {};
  const plate: Record<string, Setting> = {};
  const local: Record<string, Record<string, Setting>> = {};
  const comparisons = distinct(rows, fields).map((row): Comparison => {
    if (!row.target) return row;
    const { key, value } = row.target;
    // Even an empty Global is a saved choice. Never turn its conflicts into plate exceptions.
    if (existingGlobal && row.scope === "global")
      return { ...row, outcome: "existing", existing: existingGlobal[key] ?? null };
    if (row.id) {
      const values = local[row.id] ?? {};
      values[key] = value;
      local[row.id] = values;
    } else if (row.scope === "global") global[key] = value;
    else plate[key] = value;
    return row;
  });
  const translated: Translation = { global, plate, local, bindings: offer.fields };
  return { translated, comparisons, blocked: comparisons.some((row) => row.scope === "region" && !row.target) };
}

export function fileValues(model: OpenModel, plate: EditorPlateId) {
  const shown = model.shown;
  if (shown.status !== "ready" || !shown.foreign) return;
  const number = model.plates.find(({ id }) => id === plate)?.sourceNumber;
  if (number == null) return;
  const { foreign } = shown;
  const rows = foreignIntents(foreign, number);
  if (!rows.length && !foreign.truncated && !foreign.purge) return;
  return { rows, purge: foreign.purge, truncated: foreign.truncated, application: shown.application };
}

function initial(model: OpenModel, plate: EditorPlateId, file: readonly ScopedIntent[]) {
  const draft = model.plans.draft(plate);
  if (!draft) return file;
  const edits = draftIntents(draft.global, draft.plate, model.plans.draftLocal(plate));
  // Resolve precedence before testing the destination. An invalid edit must not fall back to a file alias.
  const edited = new Set(edits.map(identity));
  return [...edits, ...file.filter((row) => !row.meaning || !edited.has(identity(row)))];
}

/** A first visit to a different distribution follows explicit edits, not the source profile's defaults.
 * A source-only setting that the previous adapter could not represent remains available from the file. */
function switching(
  model: OpenModel,
  plate: EditorPlateId,
  current: ProfileOffer | undefined,
  file: readonly ScopedIntent[],
) {
  const { selection, overrides } = model.plans.read(plate) ?? {};
  if (!selection) return initial(model, plate, file);
  if (!overrides) return file;
  const rows = nativeIntents(current, model.plans.process(plate)?.global ?? {}, overrides);
  const used = new Set(rows.map(identity));
  // Do not resurrect an intentional reset, but reconsider a source value the prior build could not encode.
  const fields = describeFields(current?.rules ?? [], current?.fields ?? []);
  for (const row of file) if (!used.has(identity(row)) && !compatible(row, fields).target) rows.push(row);
  return rows;
}

export function compareProfile(
  model: OpenModel,
  plate: EditorPlateId,
  current: ProfileOffer | undefined,
  next: ProfileOffer,
) {
  const destination = model.plans.namespace(plate, next.selection);
  if (!destination) return;
  const file = fileValues(model, plate);
  if (destination.known) {
    const original = nativeIntents(next, destination.global, destination.overrides);
    return { kind: "restore", original, file } as const;
  }
  const rows = switching(model, plate, current, file?.rows ?? []);
  const result = translate(rows, next, destination.globalKnown ? destination.global : undefined);
  return { kind: "translate", ...result, file } as const;
}

export type ProfileComparison = NonNullable<ReturnType<typeof compareProfile>>;
