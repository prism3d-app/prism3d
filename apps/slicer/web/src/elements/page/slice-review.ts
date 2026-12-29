import type { SavedRevision } from "@prism3d/shared/library";
import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { type PreviousSlice, previousVersionWarning, sliceDifferences, sliceHistory } from "../../server/comparison";
import type { SavePlate, SliceSaveTarget } from "../../server/save";
import type { ServerSlice } from "../../server/slice";
import { plateLabel } from "./server-slice";

interface Row {
  readonly target: SliceSaveTarget;
  replies: ReadValue<readonly PreviousSlice[]> | undefined;
  watch?: { unsubscribe(): void; retry(): void };
  selected?: string | undefined;
}

function prior({ replies, selected }: Row) {
  if (replies?.status !== "ready") return undefined;
  if (replies.data.length === 1) return replies.data[0];
  return replies.data.find(({ revision_id }) => revision_id === selected);
}

function complete(row: Row) {
  const { replies } = row;
  return replies?.status === "ready" && (replies.data.length === 0 || prior(row) !== undefined);
}

/** Compare exact ready recipes before committing their reviewed parent revisions. */
export class SliceReview {
  readonly #rows: Row[];
  #active: Row | undefined;

  constructor(
    private readonly source: SavedRevision,
    readonly slice: ServerSlice,
    readonly targets: readonly SliceSaveTarget[],
    private readonly changed: () => void,
    private readonly dismiss: () => void,
  ) {
    this.#rows = targets.map((target) => ({ target, replies: undefined }));
  }

  connect() {
    for (const row of this.#rows) {
      const resource = sliceHistory(this.source, row.target);
      if (!resource) {
        // An incomplete status response cannot prove a comparison or a new branch.
        row.replies = { status: "failed", data: undefined, error: new Error("Missing prepared plate digest") };
        continue;
      }
      row.watch = this.slice.runtime.watch(resource, (replies) => {
        row.replies = replies;
        this.changed();
      });
    }
  }

  close() {
    for (const row of this.#rows) row.watch?.unsubscribe();
  }

  get plates(): readonly SavePlate[] | undefined {
    if (!this.#rows.every(complete)) return undefined;
    return this.#rows.map((row) => {
      const old = prior(row);
      return { target: row.target, ...(old && { parent: old.revision_id }) };
    });
  }

  comparison() {
    const active = this.#active;
    const old = active && prior(active);
    if (!active || !old) return undefined;
    const { target } = active;
    const differences = sliceDifferences(old.recipe, target, target.result.estimates);
    const warning = previousVersionWarning(old.recipe, this.slice.choices.entries);
    return html`
      <h2 class="slicer-page-save-title">Compare slices</h2>
      <p class="slicer-page-caption">${this.source.projectTitle} / ${this.source.fileName} /
        Revision ${this.source.revision}</p>
      <p class="slicer-page-caption">${plateLabel(target.number)} / Previous slice → Current slice</p>
      <dl class="slicer-page-slice-differences">
        ${differences.map(
          ({ label, before, after }) =>
            html`<dt>${label}</dt><dd>${before === after ? `${before} (unchanged)` : `${before} → ${after}`}</dd>`,
        )}
      </dl>
      ${warning ? html`<p class="slicer-page-caption" role="status" data-slice-version="not-offered">${warning}</p>` : nothing}
      <p class="slicer-page-caption">Saving this result keeps the earlier revision.</p>
      <div class="slicer-page-save-actions">
        <button type="button" data-action="primary" autofocus @click=${() => this.#compare(undefined)}>Back to review</button>
        <button type="button" data-action="secondary" @click=${this.dismiss}>Cancel</button>
      </div>`;
  }

  history() {
    return this.#rows.map((row) => this.#historyRow(row));
  }

  #compare(row: Row | undefined) {
    this.#active = row;
    this.changed();
  }

  #historyRow(row: Row) {
    const { replies, target } = row;
    const label = plateLabel(target.number);
    if (!replies || replies.status === "loading")
      return html`<p role="status">Checking earlier slices for ${label}…</p>`;
    if (replies.status !== "ready") return this.#problem(row.watch, label);
    if (replies.data.length === 0) return nothing;
    const old = prior(row);
    return html`
      ${replies.data.length > 1 ? this.#branch(row, replies.data) : nothing}
      ${old ? this.#previous(row, label, old) : nothing}`;
  }

  #problem(watch: Row["watch"], label: string) {
    if (!watch) return html`<p role="alert">Could not identify the prepared result for ${label}. Slice it again.</p>`;
    return html`<p role="alert">Could not check earlier slices for ${label}.</p>
      <button type="button" data-action="secondary" autofocus @click=${() => watch.retry()}>Try again</button>`;
  }

  #previous(row: Row, label: string, old: PreviousSlice) {
    const action = this.#rows.length === 1 ? "Compare slices" : `Compare slices for ${label}`;
    return html`<p class="slicer-page-caption">${label} will follow ${old.file_name}, revision ${old.revision}.</p>
      <button type="button" data-action="secondary" @click=${() => this.#compare(row)}>${action}</button>`;
  }

  #branch(row: Row, candidates: readonly PreviousSlice[]) {
    return html`<label class="slicer-page-save-project-field">
      Previous slice for ${plateLabel(row.target.number)}
      <select .value=${row.selected ?? ""}
        @change=${({ currentTarget }: Event) => {
          if (currentTarget instanceof HTMLSelectElement) {
            row.selected = currentTarget.value;
            this.changed();
          }
        }}>
        <option value="">Choose an earlier result</option>
        ${candidates.map(
          ({ revision_id, file_name, revision }) =>
            html`<option value=${revision_id} ?selected=${row.selected === revision_id}>${file_name}, revision ${revision}</option>`,
        )}
      </select></label>`;
  }
}
