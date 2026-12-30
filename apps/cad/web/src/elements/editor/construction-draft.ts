import type { LineCurve } from "../../engine/profile";
import {
  CONSTRUCTION_FIELDS,
  type ConstructionLine,
  MAX_CONSTRUCTION_LINES,
  readConstruction,
} from "../../sketch/construction";
import { type Corner, sizeIn, withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

export type ConstructionField = (typeof CONSTRUCTION_FIELDS)[number];
type Fields = Readonly<Record<ConstructionField, string>>;

const blank: Fields = { startX: "", startY: "", endX: "", endY: "" };

/** Construction lines being added to, or changed in, the sketch that is open. */
export interface ConstructionDraft {
  readonly phase: "construction";
  readonly draft: Drawing;
  readonly lines: readonly ConstructionLine<string>[];
  readonly fields: Fields;
  /** The line the fields change. Without one, they add a line. */
  readonly editing?: string | undefined;
  /** Where the pointer is, to preview a line whose start was picked. */
  readonly hover?: Corner | undefined;
  readonly issue?: string | undefined;
}

export function startConstruction(draft: Drawing): ConstructionDraft | undefined {
  if (draft.pending) return undefined;
  return { phase: "construction", draft, lines: draft.input.construction ?? [], fields: blank };
}

const unitsOf = ({ draft }: ConstructionDraft) => draft.base.design.units;

function typed(mode: ConstructionDraft, id: string): ConstructionLine<string> {
  const [startX, startY, endX, endY] = CONSTRUCTION_FIELDS.map((field) => withUnit(mode.fields[field], unitsOf(mode)));
  return { id, startX: startX ?? "", startY: startY ?? "", endX: endX ?? "", endY: endY ?? "" };
}

function nextId({ lines }: ConstructionDraft) {
  const used = new Set(lines.map(({ id }) => id));
  let number = 1;
  while (used.has(`construction_${number}`)) number++;
  return `construction_${number}`;
}

const curveOf = (mode: ConstructionDraft, line: ConstructionLine<string>) =>
  readConstruction([line], mode.draft.base.design)?.[0];

/** The lines to draw: the ones placed, without the one being changed. */
export function placedCurves(mode: ConstructionDraft): readonly LineCurve[] {
  const kept = mode.lines.filter(({ id }) => id !== mode.editing);
  return readConstruction(kept, mode.draft.base.design) ?? [];
}

const picked = (mode: ConstructionDraft) => !!mode.fields.startX && !!mode.fields.startY && !mode.fields.endX;

/** What the fields, or a picked start and the pointer, would place. */
export function previewCurve(mode: ConstructionDraft): LineCurve | undefined {
  const { hover } = mode;
  const units = unitsOf(mode);
  const end = hover && picked(mode) ? { endX: sizeIn(hover[0], units), endY: sizeIn(hover[1], units) } : {};
  const entry = { ...mode, fields: { ...mode.fields, ...end } };
  return curveOf(entry, typed(entry, "preview"));
}

const full = "This sketch already has as many construction lines as it can keep.";
const apart = "Enter a start and an end that are apart.";

/** Add the line in the fields, or change the one being edited. */
export function placeLine(mode: ConstructionDraft): ConstructionDraft {
  const { lines, editing } = mode;
  if (!editing && lines.length >= MAX_CONSTRUCTION_LINES) return { ...mode, issue: full };
  const line = typed(mode, editing ?? nextId(mode));
  if (!curveOf(mode, line)) return { ...mode, issue: apart };
  const next = editing ? lines.map((old) => (old.id === editing ? line : old)) : [...lines, line];
  return { ...mode, lines: next, fields: blank, editing: undefined, hover: undefined, issue: undefined };
}

/** The first pick is the start. The second is the end, and places the line. */
export function pickPoint(mode: ConstructionDraft, [x, y]: Corner): ConstructionDraft {
  const units = unitsOf(mode);
  if (!picked(mode))
    return { ...mode, fields: { ...blank, startX: sizeIn(x, units), startY: sizeIn(y, units) }, issue: undefined };
  return placeLine({ ...mode, fields: { ...mode.fields, endX: sizeIn(x, units), endY: sizeIn(y, units) } });
}

export function editLine(mode: ConstructionDraft, id: string): ConstructionDraft {
  const line = mode.lines.find((line) => line.id === id);
  if (!line) return mode;
  const { id: _, ...fields } = line;
  return { ...mode, fields, editing: id, hover: undefined, issue: undefined };
}

export function removeLine(mode: ConstructionDraft): ConstructionDraft {
  if (mode.draft.input.links?.some((link) => link.axis && link.axis === mode.editing))
    return { ...mode, issue: "Remove Symmetric in Other constraints before removing this construction line." };
  const lines = mode.lines.filter(({ id }) => id !== mode.editing);
  return { ...mode, lines, fields: blank, editing: undefined, issue: undefined };
}

const untouched = ({ fields, editing }: ConstructionDraft) =>
  !editing && CONSTRUCTION_FIELDS.every((field) => !fields[field]);

/** Escape first drops what is being entered. The lines already placed stay. */
export function dropEntry(mode: ConstructionDraft): ConstructionDraft | undefined {
  return untouched(mode)
    ? undefined
    : { ...mode, fields: blank, editing: undefined, hover: undefined, issue: undefined };
}

/** The open sketch with these construction lines. What was drawn is not changed. */
export function withConstruction({ draft, lines }: ConstructionDraft): Drawing {
  const { construction: _, ...rest } = draft.input;
  const input = lines.length ? { ...rest, construction: lines } : rest;
  return { ...draft, input, issue: undefined } as Drawing;
}
