import type { Plane } from "../../engine/engine";
import { type BEZIER_FIELDS, MAX_PATH_SEGMENTS } from "../../sketch/path";
import { readSketch, type SketchInput } from "../../sketch/sketch";
import type { Suggestions } from "./line-constraints";
import { type Corner, type Kept, keptOf, type LineInput, withUnit } from "./sketch-input";
import type { SketchDraft } from "./sketch-workspace";

export type PathInput = Extract<SketchInput, { shape: "path" }>;
export type Segment = PathInput["segments"][number];
export type PathTool = Segment["kind"];
export type PathField = "x" | "y" | "radius" | "start" | "sweep" | "length" | "angle" | (typeof BEZIER_FIELDS)[number];
export type PathFields = Readonly<Partial<Record<PathField, string>>>;

export interface PathDraft extends SketchDraft, Suggestions {
  readonly phase: "path";
  readonly input: PathInput;
  readonly tool: PathTool;
  readonly fields: PathFields;
  readonly edit?: string | undefined;
  readonly radial?: boolean | undefined;
  readonly hover?: Corner | undefined;
  readonly cursor?: Corner | undefined;
}

const decimal = new Intl.NumberFormat("en-US", { useGrouping: false, maximumSignificantDigits: 17 });
// Adding zero turns the negative zero of a flipped axis into a plain zero.
export const lengthText = (value: number) => `${decimal.format(value + 0)} mm`;
export const angleText = (value: number) => `${decimal.format(value)} deg`;

export const emptyPath = (plane: Plane, face: PathInput["face"], kept?: Kept): PathInput => ({
  shape: "path",
  plane,
  ...(face && { face }),
  ...keptOf(kept),
  x: "",
  y: "",
  segments: [],
});

export function convertLine({ segments, ...line }: LineInput): PathInput {
  if (!segments.length) return emptyPath(line.plane, line.face, line);
  return { ...line, shape: "path", segments: segments.map((segment) => ({ kind: "line", ...segment })) };
}

export const atAnchor = (input: PathInput, [x, y]: Corner): PathInput => ({
  ...input,
  x: lengthText(x),
  y: lengthText(y),
});

export function nextId({ segments, close, rounds = [] }: PathInput) {
  const used = new Set([...segments, ...rounds].map(({ id }) => id)).add(close ?? "");
  let number = segments.length + 1;
  while (used.has(`segment_${number}`)) number++;
  return `segment_${number}`;
}

export function resolved({ input, base }: PathDraft, given = input) {
  const shape = given.x && readSketch(given, base.design);
  return shape && shape.shape === "path" ? shape : undefined;
}

export const hasPendingPlacement = (draft: PathDraft) =>
  draft.edit || draft.radial || draft.hover || draft.issue || Object.keys(draft.fields).length;

export function canPlace({ input, edit, pending }: PathDraft) {
  return !pending && (!!edit || (input.close === undefined && input.segments.length < MAX_PATH_SEGMENTS));
}

export function canClosePath({ input, edit, pending }: PathDraft) {
  return !pending && edit === undefined && input.close === undefined && input.segments.length > 0;
}

export function withSegment(draft: PathDraft, segment: Segment): PathInput {
  const { input, edit } = draft;
  const segments = edit ? input.segments.map((old) => (old.id === edit ? segment : old)) : [...input.segments, segment];
  return { ...input, ...updatedCenter(draft), segments };
}

function updatedCenter({ input, edit, base, fields }: PathDraft) {
  if (!edit || input.segments[0]?.id !== edit) return;
  const units = base.design.units;
  return { x: withUnit(fields.x ?? input.x, units), y: withUnit(fields.y ?? input.y, units) };
}

export function prepared(draft: PathDraft, segment: Segment) {
  const input = withSegment(draft, segment);
  const shape = resolved(draft, input);
  const curve = shape?.curves.find(({ item }) => item === segment.id);
  return shape && curve ? { input, shape, curve } : undefined;
}

export function resetPath(draft: PathDraft, input = draft.input): PathDraft {
  return {
    ...draft,
    input,
    fields: {},
    edit: undefined,
    radial: undefined,
    hover: undefined,
    issue: undefined,
    conflict: undefined,
  };
}
