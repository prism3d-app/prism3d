import { html, nothing, render } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import { archiveDownloadPath, downloadPath, RESULT_GROUP_LIMIT } from "../../server/api";
import type { CompletedSlice } from "../../server/results";
import type { ServerSlice } from "../../server/slice";
import { plateLabel } from "./server-slice";

const ZIP_NAME = "sliced-plates.zip";

interface Context {
  readonly source: string;
  readonly plates: readonly { readonly id: EditorPlateId; readonly name: string | null; readonly number: number }[];
}

function fileName({ number, result }: CompletedSlice) {
  return `Plate-${number}.${result.format === "sliced_three_mf" ? "3mf" : result.format}`;
}

function plateTitle({ plates }: Context, { editorPlate, number }: CompletedSlice) {
  const entry = plates.find(({ id }) => id === editorPlate);
  const title = plateLabel(entry?.number ?? number);
  return entry?.name ? `${title} · ${entry.name}` : title;
}

function estimateDetails(targets: readonly CompletedSlice[]) {
  const seconds = targets.map((target) => target.result.estimates?.print_seconds);
  const weights = targets.map((target) => target.result.estimates?.filaments);
  const details: string[] = [];
  if (seconds.every((time): time is number => typeof time === "number")) {
    const minutes = Math.round(seconds.reduce((sum, time) => sum + time, 0) / 60);
    details.push(minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`);
  }
  const materials = weights.flatMap((filaments) => filaments ?? []);
  if (weights.every((filaments) => filaments?.length) && materials.every((item) => item.total_milligrams !== null)) {
    const grams = materials.reduce((sum, { total_milligrams }) => sum + (total_milligrams ?? 0), 0) / 1_000;
    details.push(`${grams.toLocaleString(undefined, { maximumFractionDigits: 1 })} g`);
  }
  return details;
}

function directDownload(
  slice: ServerSlice,
  target: CompletedSlice,
  content: string | ReturnType<typeof html>,
  finish?: () => void,
) {
  const base = slice.runtime.apiBase("slicer");
  if (!base || slice.completed(target.editorPlate) !== target) return nothing;
  const guard = (event: Event) => {
    if (slice.completed(target.editorPlate) !== target) {
      event.preventDefault();
    } else if (finish) {
      setTimeout(finish, 0);
    }
  };
  return html`<a class=${finish ? "slicer-page-download-row" : "link-chip"}
    href=${base + downloadPath(target)} download=${fileName(target)} @click=${guard}>${content}</a>`;
}

function row(title: string, details: readonly string[]) {
  return html`<span>${title}<small class="slicer-page-download-detail">${details.join(" · ")}</small></span><span aria-hidden="true">›</span>`;
}

type Selection = {
  readonly slice: ServerSlice;
  readonly current: CompletedSlice | undefined;
  readonly completed: readonly CompletedSlice[];
  readonly context: Context;
};

function sameResults({ slice, current, completed }: Selection) {
  if (current !== slice.selectedResult) return false;
  const next = slice.completed();
  return completed.length === next.length && completed.every((target, index) => target === next[index]);
}

function sameContext(before: Context, after: Context | undefined) {
  return (
    before.source === after?.source &&
    before.plates.length === after.plates.length &&
    before.plates.every(({ id, name }, index) => id === after.plates[index]?.id && name === after.plates[index]?.name)
  );
}

export class DownloadSliceDialog {
  readonly #dialog: HTMLDialogElement;
  #selection: Selection | undefined;
  #opener: HTMLElement | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly context: () => Context | undefined,
  ) {
    this.#dialog = host.ownerDocument.createElement("dialog");
    this.#dialog.className = "slicer-page-download-dialog";
    this.#dialog.setAttribute("aria-label", "Download sliced files");
    this.#dialog.addEventListener("keydown", (event) => event.stopPropagation());
    this.#dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.close();
    });
  }

  action(slice: ServerSlice) {
    if (slice.completed().length > 1) {
      return html`<button type="button" data-action="secondary" @click=${(event: Event) => this.#open(slice, event)}>
        Download</button>`;
    }
    const target = slice.selectedResult;
    return target ? directDownload(slice, target, "Download") : nothing;
  }

  sync() {
    if (this.#selection && !this.#matches(this.#selection)) this.close();
  }

  #matches(selection: Selection) {
    return sameResults(selection) && sameContext(selection.context, this.context());
  }

  close = () => {
    if (!this.#selection) return;
    this.#selection = undefined;
    this.#dialog.close();
    this.#dialog.remove();
    render(nothing, this.#dialog);
    if (this.#opener?.isConnected) this.#opener.focus();
    this.#opener = undefined;
  };

  #open(slice: ServerSlice, event: Event) {
    const context = this.context();
    if (!context || this.#selection) return;
    const selection = { slice, current: slice.selectedResult, completed: slice.completed(), context };
    if (selection.completed.length < 2) return;
    this.#selection = selection;
    if (event.currentTarget instanceof HTMLElement) this.#opener = event.currentTarget;
    render(this.#contents(selection), this.#dialog);
    this.host.append(this.#dialog);
    this.#dialog.showModal();
    this.#dialog.querySelector<HTMLElement>("a, button")?.focus();
  }

  #archive(selection: Selection) {
    const { slice, completed } = selection;
    const base = slice.runtime.apiBase("slicer");
    if (!base) return nothing;
    const guard = (event: Event) => {
      if (!this.#matches(selection)) {
        event.preventDefault();
        this.close();
      } else {
        // Leave the anchor connected through its native download activation.
        setTimeout(this.close, 0);
      }
    };
    return html`<a class="slicer-page-download-row" href=${base + archiveDownloadPath(completed)}
      download=${ZIP_NAME} @click=${guard}>${row(`Download all ${completed.length} completed plates`, [
        ...estimateDetails(completed),
        "ZIP",
      ])}</a>`;
  }

  #contents(selection: Selection) {
    const { slice, current, completed, context } = selection;
    const omitted = context.plates.length - completed.length;
    const individual = (target: CompletedSlice) =>
      directDownload(
        slice,
        target,
        row(`Download ${plateTitle(context, target)}`, [fileName(target), ...estimateDetails([target])]),
        this.close,
      );
    return html`
      <h2 class="slicer-page-download-title">Download sliced files</h2>
      <p class="slicer-page-caption">${context.source}</p>
      <p class="slicer-page-caption">Choose a download. This won’t create a Library revision.</p>
      ${
        omitted > 0
          ? html`<p class="slicer-page-caption" data-download-omitted=${omitted}>${completed.length} of ${context.plates.length} plates have current results.
          Incomplete, stale and expired results aren’t included.</p>`
          : nothing
      }
      ${current ? individual(current) : html`<p data-download-unavailable>The selected plate has no current result.</p>`}
      ${
        completed.length <= RESULT_GROUP_LIMIT
          ? html`${this.#archive(selection)}
            <p class="slicer-page-caption">If the ZIP is unavailable, return to the model and download each plate separately.</p>`
          : html`
        <p data-download-limit=${RESULT_GROUP_LIMIT}>A ZIP can contain up to ${RESULT_GROUP_LIMIT} plates. Download the plates individually:</p>
        ${completed.filter((target) => target !== current).map(individual)}`
      }
      <div class="slicer-page-download-actions">
        <button type="button" data-action="secondary" @click=${this.close}>Cancel</button>
      </div>`;
  }
}
