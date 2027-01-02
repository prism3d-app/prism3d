import { type Depth, type Editing, extrudeCommand } from "./extrude-draft";
import { depthIssue, extentFocus, hasExtent } from "./extrude-extent";
import type { ExtrudePreview } from "./extrude-preview";

interface CommitSite {
  readonly preview: ExtrudePreview;
  readonly current: () => Depth | undefined;
  readonly valid: (editing: Editing) => boolean;
  readonly show: (draft: Depth, focus?: string) => void;
  readonly close: () => void;
}

export async function commitExtrusion({ preview, current, valid, show, close }: CommitSite) {
  const draft = preview.forCommit();
  if (!draft) return;
  const refuse = (issue: string) => show({ ...draft, issue }, extentFocus(draft));
  const changed = "The design changed. Cancel and reopen Extrude.";
  if (!valid(draft)) return refuse(changed);
  if (!hasExtent(draft)) return refuse(depthIssue(draft));
  const pending = { ...draft, committing: true };
  show(pending);
  const built = await preview.check(draft);
  if (current() !== pending) return;
  if (!valid(draft)) return refuse(changed);
  if (built.issue) return refuse(built.issue);
  const answer = await draft.open.run(extrudeCommand(draft));
  if (current() !== pending) return;
  if (answer?.ok) return close();
  refuse("CAD couldn’t finish the extrusion. Your changes are still here.");
  preview.refresh();
}
