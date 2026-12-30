import { rectangleProfile } from "../../sketch/rectangle";
import { type CornerRound, roundableCorners } from "../../sketch/round";
import type { SketchInput, SketchShape } from "../../sketch/sketch";
import { readSketch } from "../../sketch/sketch";
import { blankLineFields } from "./line-draft";
import { resetPath } from "./path-draft";
import { type Corner, unitInput, withUnit } from "./sketch-input";
import type { Drawing } from "./sketch-mode";

type RoundInput = Extract<SketchInput, { shape: "rectangle" | "line" | "path" }>;
type Choice = ReturnType<typeof roundableCorners>[number];

export interface RoundDraft {
  readonly phase: "round";
  readonly draft: Drawing;
  readonly input: RoundInput;
  readonly original: SketchShape;
  readonly choices: readonly Choice[];
  readonly unavailable: readonly string[];
  readonly rounded: SketchShape | undefined;
  readonly selection?: { readonly after: string; readonly radius: string; readonly issue?: true };
}

export function startRound(draft: Drawing): RoundDraft | undefined {
  const { pending, base } = draft;
  const input = draft.phase === "draw" ? unitInput(draft.input, base.design.units) : draft.input;
  if (pending || !supportsRounding(input)) return undefined;
  const { rounds: _rounds, ...plain } = input;
  const original = readSketch(plain, base.design);
  if (!original) return undefined;
  const choices = choicesOf(original);
  const available = new Set(choices.map(({ after }) => after));
  const unavailable = (input.rounds ?? []).map(({ after }) => after).filter((after) => !available.has(after));
  if (!choices.length && !unavailable.length) return undefined;
  const rounded = readSketch(input, base.design);
  return { phase: "round", draft, input, original, choices, unavailable, rounded };
}

function supportsRounding(input: SketchInput): input is RoundInput {
  return input.shape === "rectangle" || input.shape === "path" || input.shape === "line";
}

function choicesOf(shape: SketchShape) {
  if ("curves" in shape) return roundableCorners(shape.curves, "open" in shape && !!shape.open);
  return shape.shape === "rectangle" ? roundableCorners(rectangleProfile(shape)?.curves ?? [], false) : [];
}

export function pickRound(mode: RoundDraft, after: string): RoundDraft {
  const saved = mode.input.rounds?.find((round) => round.after === after);
  return { ...mode, selection: { after, radius: saved?.radius ?? "" } };
}

export function cornerAt({ choices }: RoundDraft, [x, y]: Corner, pixelsPerMm: number) {
  const threshold = 10 / pixelsPerMm;
  let gap = threshold;
  let chosen: Choice | undefined;
  for (const choice of choices) {
    const distance = Math.hypot(choice.point[0] - x, choice.point[1] - y);
    if (distance >= gap) continue;
    chosen = choice;
    gap = distance;
  }
  return chosen?.after;
}

function roundId(mode: RoundDraft) {
  const { original, input } = mode;
  const used = new Set(input.rounds?.map(({ id }) => id));
  if ("curves" in original) for (const { item } of original.curves) used.add(item);
  // A closing edge may not be emitted when the ends meet, but its ID is still reserved.
  if ("close" in input && input.close) used.add(input.close);
  let number = 1;
  while (used.has(`round_${number}`)) number++;
  return `round_${number}`;
}

function withRounds({ rounds: _rounds, ...bare }: RoundInput, rounds: readonly CornerRound<string>[]): RoundInput {
  return rounds.length ? { ...bare, rounds } : bare;
}

export function tryRound(mode: RoundDraft) {
  const { input, selection, draft } = mode;
  if (!selection) return undefined;
  const { after, radius } = selection;
  const rounds = input.rounds ?? [];
  const previous = rounds.find((round) => round.after === after);
  const changed = { after, id: previous?.id ?? roundId(mode), radius: withUnit(radius, draft.base.design.units) };
  const candidate = withRounds(input, [...rounds.filter((round) => round.after !== after), changed]);
  const shape = readSketch(candidate, draft.base.design);
  return shape ? { candidate, shape, id: changed.id } : undefined;
}

export function removeRound({ input, selection }: RoundDraft) {
  return withRounds(
    input,
    (input.rounds ?? []).filter(({ after }) => after !== selection?.after),
  );
}

export function acceptRound(mode: RoundDraft, input: RoundInput): Drawing {
  const { draft } = mode;
  if (draft.phase === "line" && input.shape === "line")
    return { ...draft, input, fields: blankLineFields, hover: undefined, issue: undefined };
  if (draft.phase === "path" && input.shape === "path") return resetPath(draft, input);
  if (draft.phase === "draw" && input.shape === "rectangle")
    return { ...draft, input, first: undefined, hover: undefined, issue: undefined };
  throw new Error("The round editor changed the sketch's kind");
}
