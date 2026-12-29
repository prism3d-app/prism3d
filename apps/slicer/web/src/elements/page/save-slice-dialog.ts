import type { SavedRevision } from "@prism3d/shared/library";
import { html, nothing, render } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import {
  type ConfirmedSave,
  deviceSave,
  forgetRefusedSave,
  librarySave,
  previousSave,
  type SavedSlice,
  type SliceSaveTarget,
} from "../../server/save";
import type { ServerSlice } from "../../server/slice";
import { serverName } from "../../server/wire";
import { DeviceSaveChoice, type ProjectChoice, saveTitle } from "./device-save-choice";
import { plateLabel } from "./server-slice";

type Selection = {
  readonly source: SavedRevision | File;
  readonly target: SliceSaveTarget;
  readonly slice: ServerSlice;
};
const libraryTitle = "Save sliced file";

const errors = new Map([
  ["not_found", "The slice or its project is no longer available. If the slice expired, slice again."],
  ["forbidden", "You no longer have permission to save this result."],
  ["sign_in", "Sign in again to save this result."],
  ["limit", "The sliced file is too large for Library."],
  ["no_space", "Library doesn’t have enough space for this file."],
  ["lost_reply", "The save couldn’t be confirmed. Try again to check the same save."],
  ["stale_attempt", "The save couldn’t be finished. Check the project and try again."],
]);

export class SaveSliceDialog {
  readonly #dialog: HTMLDialogElement;
  #source: Selection | undefined;
  #choice: DeviceSaveChoice | undefined;
  #attempt: ConfirmedSave | undefined;
  #stop: (() => void) | undefined;
  #opener: HTMLElement | undefined;

  constructor(private readonly host: HTMLElement) {
    const dialog = host.ownerDocument.createElement("dialog");
    dialog.className = "slicer-page-save-dialog";
    dialog.addEventListener("keydown", (event) => event.stopPropagation());
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      this.#dismiss();
    });
    this.#dialog = dialog;
  }

  open(source: SavedRevision | File, slice: ServerSlice, target: SliceSaveTarget, event: Event) {
    if (this.#source) return;
    this.#source = { source, target, slice };
    if (event.currentTarget instanceof HTMLElement) this.#opener = event.currentTarget;
    this.#dialog.setAttribute("aria-label", source instanceof File ? saveTitle : libraryTitle);
    this.#attach(
      source instanceof File
        ? previousSave(slice, target)
        : librarySave(slice, target, source.projectId, source.fileName),
    );
    if (source instanceof File && !this.#attempt) this.#choose(source, slice, target);
    this.#render();
    this.host.append(this.#dialog);
    this.#dialog.showModal();
  }

  keepOnly(target: SliceSaveTarget | undefined) {
    const source = this.#source;
    if (source && (source.target.id !== target?.id || source.target.plate !== target.plate)) this.close();
  }

  close() {
    this.#attach(undefined);
    this.#choice?.close();
    this.#choice = undefined;
    this.#source = undefined;
    this.#dialog.close();
    this.#dialog.remove();
    if (this.#opener?.isConnected) this.#opener.focus();
    this.#opener = undefined;
  }

  #dismiss = () => {
    if (this.#attempt?.progress.status !== "saving") this.close();
  };

  #attach(save: ConfirmedSave | undefined) {
    this.#stop?.();
    this.#attempt = save;
    this.#stop = save?.listen(this.#render);
  }

  #choose(source: File, slice: ServerSlice, target: SliceSaveTarget) {
    const submit = (choice: ProjectChoice) => {
      if (this.#source?.source !== source || this.#attempt) return;
      const save = deviceSave(slice, target, source, choice);
      this.#choice?.close();
      this.#choice = undefined;
      this.#attach(save);
      void save.confirm();
    };
    this.#choice = new DeviceSaveChoice(
      slice.runtime,
      source.name,
      plateLabel(target.number),
      this.#render,
      this.#dismiss,
      submit,
    );
  }

  #chooseAgain = () => {
    const selection = this.#source;
    const save = this.#attempt;
    if (!(selection?.source instanceof File) || !save?.canChangeDestination) return;
    forgetRefusedSave(selection.slice, save);
    this.#attach(undefined);
    this.#choose(selection.source, selection.slice, selection.target);
    this.#render();
  };

  #render = () => {
    const selection = this.#source;
    if (!selection) return;
    render(this.#attempt ? this.#contents(selection, this.#attempt) : this.#choice?.render(), this.#dialog);
    if (this.#dialog.open && this.#attempt?.progress.status !== "saving") {
      this.#dialog.querySelector<HTMLElement>("[autofocus]")?.focus();
    }
  };

  #contents({ source, target }: Selection, save: ConfirmedSave) {
    const progress = save.progress;
    const device = source instanceof File;
    if (progress.status === "saved") return this.#finished(progress, device);
    const { target: printer, settings } = target.profile;
    const [version] = target.version.split("+");
    const subject = device
      ? `${source.name} / This device → ${save.projectTitle}`
      : `${source.projectTitle} / ${source.fileName} / Revision ${source.revision}`;
    return html`
      <h2 class="slicer-page-save-title">${device ? saveTitle : libraryTitle}</h2>
      <p class="slicer-page-caption">${subject}</p>
      <p class="slicer-page-save-summary">${plateLabel(target.number)}</p>
      <p>${serverName[target.server]} ${version} · Server</p>
      <p class="slicer-page-caption">${printer.model} · ${printer.nozzle_microns / 1_000} mm<br>
        ${settings.profiles.process} · ${settings.profiles.filaments.join(", ")}</p>
      ${device ? nothing : html`<p class="slicer-page-caption">Save a new sliced revision. The source and earlier slices stay unchanged.</p>`}
      ${this.#outcome(save, device)}`;
  }

  #finished({ project, revision }: SavedSlice, device: boolean) {
    const path = `/workspace/library/projects/${encodeURIComponent(project)}#revision-${encodeURIComponent(revision)}`;
    return html`
      <h2 class="slicer-page-save-title">Sliced file saved</h2>
      <p role="status">${device ? "The source file and sliced revision are in Library." : "A new sliced revision is in Library."}</p>
      <div class="slicer-page-save-actions">
        <a class="link-chip" href=${appHref(path, this.host.ownerDocument)}>Open in Library</a>
        <button type="button" data-action="secondary" autofocus @click=${this.#dismiss}>Done</button>
      </div>`;
  }

  #outcome(save: ConfirmedSave, device: boolean) {
    const progress = save.progress;
    const saving = progress.status === "saving";
    return html`
      ${saving ? html`<p role="status">${device ? "Saving source file and sliced revision…" : "Saving sliced revision…"}</p>` : nothing}
      ${
        progress.status === "failed"
          ? html`<p role="alert" data-error=${progress.code}>${errors.get(progress.code) ?? "The sliced file couldn’t be saved."}</p>`
          : nothing
      }
      <div class="slicer-page-save-actions">
        ${
          device && save.canChangeDestination
            ? html`<button type="button" data-action="secondary" @click=${this.#chooseAgain}>Choose another project</button>`
            : nothing
        }
        <button type="button" data-action="primary" autofocus ?disabled=${saving} @click=${() => void save.confirm()}>
          ${progress.status === "failed" ? "Try again" : "Save revision"}
        </button>
        <button type="button" data-action="secondary" ?disabled=${saving} @click=${this.#dismiss}>Cancel</button>
      </div>`;
  }
}
