import type { Flat } from "../../engine/engine";
import { nearestDimension } from "./dimension-draft";
import { type Edge, initialMeasure, type Measure, type Pair, type Relation, relationChange } from "./relation-draft";
import { releaseRelation } from "./relation-release";
import type { Drawing } from "./sketch-mode";

type Position = "first" | "second";
type Stage =
  | { readonly kind: "pick"; readonly next: Position }
  | { readonly kind: "conflict"; readonly attempted: Relation["kind"] }
  | { readonly kind: "edit" | "link"; readonly measure: Measure; readonly value: string; readonly invalid: boolean };

export type RelationDraft = Pair & { readonly phase: "relations"; readonly stage: Stage };
export const relationStart = ".cad-editor-first-edge";
const tool = ".cad-editor-relations-tool";
const valueField = ".cad-editor-relation-value";
const picking = { kind: "pick", next: "first" } as const;

function swap(mode: RelationDraft, position: Position, edge: Edge) {
  const other = position === "first" ? "second" : "first";
  const keep = mode[other] === edge ? mode[position] : mode[other];
  const stage: Stage = { kind: "pick", next: other };
  return { ...mode, [position]: edge, [other]: keep, stage };
}

type Show = (mode: RelationDraft | Drawing, focus?: string) => void;

export function relationActions(current: () => RelationDraft | undefined, show: Show) {
  const change = (stage: Stage, focus?: string) => {
    const mode = current();
    if (mode) show({ ...mode, stage }, focus);
  };
  const edit = (value: string, focus?: string) => {
    const stage = current()?.stage;
    if (stage && "measure" in stage) change({ ...stage, kind: "edit", value, invalid: false }, focus);
  };
  function apply(kind: Relation["kind"]) {
    const mode = current();
    if (!mode) return;
    const value = "value" in mode.stage ? mode.stage.value : "";
    const next = relationChange(mode, kind, value);
    if (next) show(next, tool);
    else if (mode.stage.kind === "edit") change({ ...mode.stage, invalid: true }, valueField);
    else change({ kind: "conflict", attempted: kind }, ".cad-editor-keep-dimensions");
  }
  return {
    apply,
    input: (value: string) => edit(value),
    use: (name: string) => edit(name, valueField),
    choose(position: Position, edge: Edge) {
      const mode = current();
      if (mode) show(swap(mode, position, edge));
    },
    click(point: Flat, pixelsPerMm: number) {
      const mode = current();
      if (mode?.stage.kind !== "pick") return;
      const target = nearestDimension(mode.edges, point, pixelsPerMm);
      const edge = mode.edges.find((item) => item === target);
      if (edge) show(swap(mode, mode.stage.next, edge));
    },
    measure(measure: Measure) {
      const mode = current();
      if (mode) change({ kind: "edit", measure, value: initialMeasure(mode, measure), invalid: false }, valueField);
    },
    link() {
      const stage = current()?.stage;
      if (stage?.kind === "edit")
        change({ ...stage, kind: "link" }, ".cad-editor-dimension-link:not(:disabled), .cad-editor-dimension-back");
    },
    submit(event: SubmitEvent) {
      event.preventDefault();
      const stage = current()?.stage;
      if (stage?.kind === "edit") apply(stage.measure);
    },
    remove(relation?: Relation) {
      const mode = current();
      if (mode) show(releaseRelation(mode.draft, relation), tool);
    },
    cancel() {
      const mode = current();
      if (!mode) return;
      const { stage } = mode;
      if (stage.kind === "link") change({ ...stage, kind: "edit" }, valueField);
      else if (stage.kind === "edit") change(picking, relationStart);
      else show(mode.draft, tool);
    },
  };
}

export type RelationActions = ReturnType<typeof relationActions>;
