import { html } from "lit";
import { constructionActions } from "./construction-actions";
import type { ConstructionDraft } from "./construction-draft";
import { constructionWorkspace } from "./construction-workspace";
import { type DimensionDraft, dimensionActions } from "./dimension-actions";
import { dimensionWorkspace } from "./dimension-workspace";
import { linkActions } from "./link-actions";
import { type LinkDraft, linkNames } from "./link-draft";
import { linkWorkspace } from "./link-workspace";
import { mirrorActions } from "./mirror-actions";
import type { MirrorDraft } from "./mirror-draft";
import { mirrorWorkspace } from "./mirror-workspace";
import { moveLabels } from "./move-definition";
import { type MoveDraft, moveActions } from "./move-draft";
import { moveWorkspace } from "./move-workspace";
import { offsetActions } from "./offset-actions";
import type { OffsetDraft } from "./offset-draft";
import { offsetWorkspace } from "./offset-workspace";
import { projectionActions } from "./projection-actions";
import type { ProjectionDraft } from "./projection-draft";
import { projectionWorkspace } from "./projection-workspace";
import { type RelationDraft, relationActions } from "./relation-actions";
import { relationWorkspace } from "./relation-workspace";
import type { Drawing } from "./sketch-mode";
import type { Draft } from "./sketch-workspace";
import { trimActions } from "./trim-actions";
import type { TrimDraft } from "./trim-draft";
import { trimWorkspace } from "./trim-workspace";

/** A mode over the open sketch that changes its guides, its ends or its outline, and then goes back to it. */
export type GuideDraft =
  | ConstructionDraft
  | ProjectionDraft
  | TrimDraft
  | OffsetDraft
  | MirrorDraft
  | MoveDraft
  | DimensionDraft
  | RelationDraft
  | LinkDraft;
type Phased = { readonly phase: string };

export function selectionStatus(mode: GuideDraft) {
  if (mode.phase === "move") return html`<p class="cad-editor-selection">Move sketch · ${moveLabels[mode.state]}</p>`;
  if (mode.phase === "links")
    return html`<p class="cad-editor-selection">Other constraints · ${mode.pair ? linkNames[mode.pair.kind] : "Check links"}</p>`;
  if (mode.phase === "relations")
    return html`<p class="cad-editor-selection">Constraints · ${mode.first.label} and ${mode.second.label}</p>`;
  if (mode.phase === "dimension")
    return html`<p class="cad-editor-selection">Dimension · ${mode.selected.label} · ${mode.selected.field}</p>`;
  return undefined;
}

export function guideModes(
  current: () => Phased | undefined,
  show: (mode: GuideDraft | Drawing | undefined, focus?: string) => void,
) {
  const of =
    <P extends GuideDraft["phase"]>(phase: P) =>
    () => {
      const mode = current();
      return mode?.phase === phase ? (mode as Extract<GuideDraft, { phase: P }>) : undefined;
    };
  const construction = constructionActions(of("construction"), show);
  const projection = projectionActions(of("projection"), show);
  const trim = trimActions(of("trim"), show);
  const offset = offsetActions(of("offset"), show);
  const mirror = mirrorActions(of("mirror"), show);
  const dimension = dimensionActions(of("dimension"), show);
  const relations = relationActions(of("relations"), show);
  const links = linkActions(of("links"), show);
  const move = moveActions(of("move"), show);
  function constraints(mode: Draft | GuideDraft) {
    if (mode.phase === "move") return moveWorkspace(mode, move);
    if (mode.phase === "links") return linkWorkspace(mode, links);
    if (mode.phase === "relations") return relationWorkspace(mode, relations);
    return mode.phase === "dimension" ? dimensionWorkspace(mode, dimension) : undefined;
  }
  const leave = {
    move: move.cancel,
    links: links.cancel,
    relations: relations.cancel,
    dimension: dimension.cancel,
    construction: construction.cancel,
    projection: projection.done,
    trim: trim.done,
    offset: offset.cancel,
    mirror: mirror.cancel,
  };
  return {
    /** Escape leaves one of these modes. Whether it was in one. */
    escape({ phase }: Phased) {
      if (!Object.hasOwn(leave, phase)) return false;
      leave[phase as keyof typeof leave]();
      return true;
    },
    /** The mode's workspace, or nothing for any other mode. */
    render(mode: Draft | GuideDraft) {
      if (mode.phase === "construction") return constructionWorkspace(mode, construction);
      if (mode.phase === "projection") return projectionWorkspace(mode, projection);
      if (mode.phase === "offset") return offsetWorkspace(mode, offset);
      if (mode.phase === "mirror") return mirrorWorkspace(mode, mirror);
      return mode.phase === "trim" ? trimWorkspace(mode, trim) : constraints(mode);
    },
  };
}
