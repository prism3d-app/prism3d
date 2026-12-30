import { constructionActions } from "./construction-actions";
import type { ConstructionDraft } from "./construction-draft";
import { constructionWorkspace } from "./construction-workspace";
import { projectionActions } from "./projection-actions";
import type { ProjectionDraft } from "./projection-draft";
import { projectionWorkspace } from "./projection-workspace";
import type { Drawing } from "./sketch-mode";
import { trimActions } from "./trim-actions";
import type { TrimDraft } from "./trim-draft";
import { trimWorkspace } from "./trim-workspace";

/** A mode over the open sketch that changes its guides or its ends, and then goes back to it. */
export type GuideDraft = ConstructionDraft | ProjectionDraft | TrimDraft;
type Phased = { readonly phase: string };

export function guideModes(
  current: () => Phased | undefined,
  show: (mode: GuideDraft | Drawing, focus?: string) => void,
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
  const leave = { construction: construction.cancel, projection: projection.done, trim: trim.done };
  return {
    /** Escape leaves one of these modes. Whether it was in one. */
    escape({ phase }: Phased) {
      if (!Object.hasOwn(leave, phase)) return false;
      leave[phase as keyof typeof leave]();
      return true;
    },
    /** The mode's workspace, or nothing for any other mode. */
    render(mode: Phased | GuideDraft) {
      if (mode.phase === "construction") return constructionWorkspace(mode as ConstructionDraft, construction);
      if (mode.phase === "projection") return projectionWorkspace(mode as ProjectionDraft, projection);
      return mode.phase === "trim" ? trimWorkspace(mode as TrimDraft, trim) : undefined;
    },
  };
}
