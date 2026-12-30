import type { Design, Units } from "../../design/design";
import { evaluate } from "../../design/formula/evaluate";
import { parameterValues } from "../../design/formula/parameters";
import type { Plane } from "../../engine/engine";
import type { LineCurve } from "../../engine/profile";
import { type LineSegment, lineEnd, MAX_LINE_SEGMENTS } from "../../sketch/line";
import { readSketch } from "../../sketch/sketch";
import { type Corner, type LineInput, withUnit } from "./sketch-input";
import type { SketchDraft } from "./sketch-workspace";

export type LineField = "length" | "angle";

export interface LineDraft extends SketchDraft {
  readonly phase: "line";
  readonly input: LineInput;
  readonly fields: Readonly<Record<LineField, string>>;
  readonly hover?: Corner | undefined;
  readonly cursor?: Corner | undefined;
}

export const blankLineFields = { length: "", angle: "" } as const;

// Formula literals don't accept scientific notation. Keep pointer values without rounding to a grid.
const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, maximumSignificantDigits: 17 });

export const emptyLine = (plane: Plane, face: LineInput["face"], placement?: LineInput["placement"]): LineInput => ({
  shape: "line",
  plane,
  ...(face && { face }),
  ...(placement && { placement }),
  x: "",
  y: "",
  segments: [],
});

export const startAt = (input: LineInput, [x, y]: Corner): LineInput => ({
  ...input,
  x: `${decimal.format(x)} mm`,
  y: `${decimal.format(y)} mm`,
});

export function nextLineId({ segments, rounds = [] }: LineInput) {
  const used = new Set([...segments, ...rounds].map(({ id }) => id));
  let number = segments.length + 1;
  while (used.has(`line_${number}`)) number++;
  return `line_${number}`;
}

export function canExtend({ input, pending }: LineDraft) {
  return !pending && input.close === undefined && input.segments.length < MAX_LINE_SEGMENTS;
}

export function lineIn(draft: LineDraft) {
  const line = draft.input.x ? readSketch(draft.input, draft.base.design) : undefined;
  return line?.shape === "line" ? line : undefined;
}

function fieldsFor({ length, angle }: LineDraft["fields"], units: Units, from: Corner, to: Corner | undefined) {
  const x = to ? to[0] - from[0] : 0;
  const y = to ? to[1] - from[1] : 0;
  return {
    length: length.trim() ? withUnit(length, units) : `${decimal.format(Math.hypot(x, y))} mm`,
    angle: angle.trim() ? withUnit(angle, "deg") : `${decimal.format((Math.atan2(y, x) * 180) / Math.PI)} deg`,
  };
}

function evaluateLine({ length, angle }: LineDraft["fields"], from: Corner, design: Design) {
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const span = evaluate(length, "length", parameters.values);
  const direction = evaluate(angle, "angle", parameters.values);
  return span.ok && direction.ok ? lineEnd(from, span.value, direction.value) : undefined;
}

export function nextLine(draft: LineDraft, line: ReturnType<typeof lineIn>, point: Corner | undefined) {
  if (!line || !canExtend(draft)) return undefined;
  const from = line.curves.at(-1)?.to ?? [line.x, line.y];
  const { design } = draft.base;
  const fields = fieldsFor(draft.fields, design.units, from, point);
  const to = evaluateLine(fields, from, design);
  if (!to) return undefined;
  const id = nextLineId(draft.input);
  const segment: LineSegment<string> = { id, ...fields };
  const curve: LineCurve = { kind: "line", item: id, from, to };
  return { segment, curve };
}

export function cancelLinePreview(draft: LineDraft): LineDraft | undefined {
  const { input, fields, hover } = draft;
  if (!input.segments.length && input.x)
    return {
      ...draft,
      input: emptyLine(input.plane, input.face, input.placement),
      fields: blankLineFields,
      hover: undefined,
      issue: undefined,
    };
  if (fields.length || fields.angle || hover || draft.issue)
    return { ...draft, fields: blankLineFields, hover: undefined, issue: undefined };
  return undefined;
}
