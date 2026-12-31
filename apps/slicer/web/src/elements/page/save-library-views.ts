import { html, nothing } from "lit";
import type { WriteLoss } from "../../open/editable-audit";
import type { LibrarySaveReview } from "../../open/library-save";

export type TransferReview = Extract<LibrarySaveReview, { transfer: unknown }>;

export function hasTransfer(review: LibrarySaveReview): review is TransferReview {
  return review.status === "review" || review.status === "ready";
}

export function lossLabel({ source, path, detail }: WriteLoss) {
  return `${source}${path ? ` · ${path}` : ""}: ${detail}`;
}

export function omissions(losses: readonly WriteLoss[], removable: boolean) {
  if (!losses.length) return nothing;
  return html`<div><p>${removable ? "Not supported, so removed from the saved copy:" : "This copy cannot be saved:"}</p>
    <ul>${losses.map((loss) => html`<li>${lossLabel(loss)}</li>`)}</ul>
  </div>`;
}

export function plateCountLabel(count: number) {
  return `${count} ${count === 1 ? "plate" : "plates"}`;
}

export function newFileFields(fileName: string, count: number) {
  return { name: fileName.slice(0, -4), extension: "3mf", noun: "file", summary: plateCountLabel(count) };
}

export function revisionReview(review: TransferReview, removable: boolean) {
  const { transfer } = review;
  const { destination } = transfer;
  if (destination.kind === "choose-project") return nothing;
  const { from } = destination;
  const revision = destination.kind === "revision";
  return html`<h2 class="slicer-page-library-title">${revision ? "Save a new revision?" : "Save as a new 3MF?"}</h2>
    <p><bdi>${from.fileName}</bdi> · Revision ${from.revision}<br>
      ${from.projectTitle} · Whole file · ${plateCountLabel(transfer.plateCount)}</p>
    ${revision ? nothing : html`<p>New file: <bdi>${transfer.fileName}</bdi></p>`}
    ${omissions(review.losses, removable)}
    <p class="slicer-page-caption">The original stays unchanged. ${revision ? "The new revision" : "The new 3MF"} keeps the source revision and its credit.</p>
    ${transfer.credit ? html`<p class="slicer-page-caption">${transfer.credit}</p>` : nothing}`;
}
