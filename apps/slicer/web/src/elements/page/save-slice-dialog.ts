import { html, render } from "lit";
import {
  type ConfirmedSave,
  deviceSave,
  forgetRefusedSave,
  librarySave,
  previousSave,
  type SliceSaveTarget,
} from "../../server/save";
import type { ServerSlice } from "../../server/slice";
import { DeviceSaveChoice, type ProjectChoice, saveTitle } from "./device-save-choice";
import {
  type DisplayPlate,
  libraryTitle,
  type SaveSource,
  saveFinished,
  saveOutcome,
  saveScope,
  saveSummary,
} from "./save-slice-views";
import { plateLabel } from "./server-slice";
import { SliceReview } from "./slice-review";

type Selection = {
  readonly source: SaveSource;
  readonly selected: SliceSaveTarget;
  readonly available: readonly SliceSaveTarget[];
  readonly slice: ServerSlice;
};

type Step =
  | { readonly kind: "scope" }
  | { readonly kind: "device"; readonly choice: DeviceSaveChoice }
  | { readonly kind: "review"; readonly review: SliceReview }
  | { readonly kind: "attempt"; readonly save: ConfirmedSave; readonly stop: () => void };

export class SaveSliceDialog {
  readonly #dialog: HTMLDialogElement;
  #selection: Selection | undefined;
  #step: Step | undefined;
  #opener: HTMLElement | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly display: DisplayPlate = ({ number }) => number,
  ) {
    const dialog = host.ownerDocument.createElement("dialog");
    dialog.className = "slicer-page-save-dialog";
    dialog.addEventListener("keydown", (event) => event.stopPropagation());
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.#dismiss();
    });
    this.#dialog = dialog;
  }

  open(
    source: SaveSource,
    slice: ServerSlice,
    selected: SliceSaveTarget,
    event: Event,
    available: readonly SliceSaveTarget[] = [selected],
  ) {
    if (this.#selection) return;
    this.#selection = { source, selected, slice, available };
    if (event.currentTarget instanceof HTMLElement) this.#opener = event.currentTarget;
    this.#dialog.setAttribute("aria-label", source instanceof File ? saveTitle : libraryTitle);
    const unresolved = previousSave(slice, [selected]);
    if (unresolved?.needsResolution || available.length === 1) this.#choose([selected]);
    else this.#show({ kind: "scope" });
    this.host.append(this.#dialog);
    this.#dialog.showModal();
  }

  keepOnly(target: SliceSaveTarget | undefined, available?: readonly SliceSaveTarget[]) {
    const { selected } = this.#selection ?? {};
    if (!selected) return;
    if (selected.id !== target?.id || selected.plate !== target.plate) {
      this.close();
      return;
    }
    const before = this.#selection?.available;
    const lost =
      available &&
      before?.some((plate) => !available.some((current) => current.id === plate.id && current.plate === plate.plate));
    if (lost) this.close();
  }

  close() {
    this.#finishStep();
    this.#selection = undefined;
    this.#dialog.close();
    this.#dialog.remove();
    if (this.#opener?.isConnected) this.#opener.focus();
    this.#opener = undefined;
  }

  #dismiss = () => {
    const step = this.#step;
    if (step?.kind === "attempt" && step.save.progress.status === "saving") return;
    this.close();
  };

  #finishStep() {
    const step = this.#step;
    this.#step = undefined;
    if (step?.kind === "attempt") step.stop();
    else if (step?.kind === "device") step.choice.close();
    else if (step?.kind === "review") step.review.close();
  }

  #show(step: Step) {
    this.#finishStep();
    this.#step = step;
    this.#render();
  }

  #observe(save: ConfirmedSave, confirm = false) {
    if (this.#step?.kind === "attempt" && this.#step.save === save) return;
    this.#show({ kind: "attempt", save, stop: save.listen(this.#render) });
    if (confirm) void save.confirm();
  }

  #choose = (targets: readonly SliceSaveTarget[]) => {
    const selection = this.#selection;
    if (!selection) return;
    const { slice, source } = selection;
    const existing = previousSave(slice, targets);
    if (existing) return this.#observe(existing);
    if (source instanceof File) return this.#device(source, slice, targets);
    const review = new SliceReview(source, slice, targets, this.#render, this.#dismiss);
    this.#show({ kind: "review", review });
    review.connect();
    this.#render();
  };

  #device(source: File, slice: ServerSlice, targets: readonly SliceSaveTarget[]) {
    const submit = (choice: ProjectChoice) => {
      if (this.#selection?.source === source && this.#step?.kind === "device") {
        this.#observe(deviceSave(slice, targets, source, choice), true);
      }
    };
    const labels = targets.map((target) => plateLabel(this.display(target))).join(", ");
    const choice = new DeviceSaveChoice(slice.runtime, source.name, labels, this.#render, this.#dismiss, submit);
    this.#show({ kind: "device", choice });
  }

  #chooseAgain = () => {
    const selection = this.#selection;
    const step = this.#step;
    if (!selection || !(selection.source instanceof File) || step?.kind !== "attempt") return;
    forgetRefusedSave(selection.slice, step.save);
    this.#choose(step.save.targets);
  };

  #render = () => {
    if (!this.#selection || !this.#step) return;
    render(this.#contents(this.#selection, this.#step), this.#dialog);
    if (this.#dialog.open) this.#dialog.querySelector<HTMLElement>("[autofocus]")?.focus();
  };

  #contents(selection: Selection, step: Step) {
    const { source } = selection;
    switch (step.kind) {
      case "scope":
        return saveScope({ ...selection, display: this.display, choose: this.#choose, dismiss: this.#dismiss });
      case "device":
        return step.choice.render();
      case "review":
        return step.review.comparison() ?? this.#review(selection, step.review);
      case "attempt": {
        const { save } = step;
        const device = source instanceof File;
        if (save.progress.status === "saved") {
          return saveFinished(
            this.host.ownerDocument,
            save.progress,
            save.targets,
            this.display,
            device,
            this.#dismiss,
          );
        }
        return html`${saveSummary(source, save.targets, this.display, save.projectTitle)}
          ${saveOutcome(save, device, this.#dismiss, this.#chooseAgain)}`;
      }
    }
  }

  #review({ source, slice }: Selection, review: SliceReview) {
    const plates = review.plates;
    const confirm = () => {
      if (this.#step?.kind !== "review" || this.#step.review !== review || source instanceof File || !plates) return;
      this.#observe(librarySave(slice, plates, source), true);
    };
    return html`
      ${saveSummary(source, review.targets, this.display)}
      ${review.history()}
      <div class="slicer-page-save-actions">
        <button type="button" data-action="primary" ?autofocus=${Boolean(plates)} ?disabled=${!plates}
          @click=${confirm}>${review.targets.length === 1 ? "Save revision" : "Save revisions"}</button>
        <button type="button" data-action="secondary" @click=${this.#dismiss}>Cancel</button>
      </div>`;
  }
}
