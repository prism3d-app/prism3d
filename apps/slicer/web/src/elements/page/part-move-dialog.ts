import { html } from "lit";
import type { MoveConfirmation } from "../../open/editor-move";
import type { Item } from "../../open/worker-side";
import { type PlateChoice, partName, partRefusal } from "./part-dialogs";
import { plateLabel } from "./server-slice";

const titleByMove = {
  into: "Move into locked plate",
  "out-of": "Move out of locked plate",
  between: "Move between locked plates",
};

export function moveRefusal(close: () => void) {
  return partRefusal(
    "Part not moved",
    "This move is no longer available. Choose the part and destination again.",
    close,
  );
}

export function confirmPlateMove(
  kind: MoveConfirmation,
  part: Item,
  from: PlateChoice,
  to: PlateChoice | undefined,
  apply: () => void,
  close: () => void,
) {
  const title = titleByMove[kind];
  const source = plateLabel(from.number);
  const target = to ? plateLabel(to.number) : "a new plate";
  const staysLocked =
    kind === "out-of" ? `${source} stays locked.` : "Manual placement is allowed. No other parts move.";
  return {
    title,
    content: html`
      <h2 class="slicer-page-name" data-locked-move>${title}</h2>
      <p class="slicer-page-caption">Move <bdi>${partName(part)}</bdi> from ${source} to ${target}. ${staysLocked}</p>
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="primary" @click=${apply}>Move</button>
        <button type="button" data-action="secondary" @click=${close} autofocus>Cancel</button>
      </div>`,
  };
}
