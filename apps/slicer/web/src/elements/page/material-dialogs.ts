import { html, nothing } from "lit";
import type { PartRef } from "../../open/part-membership";
import type { MaterialEditor } from "../../settings/material-editor";
import { paintColor } from "./material-filament";
import { MaterialRouting } from "./material-routing";
import { PartDialog } from "./part-dialog-host";
import "./material-dialogs.css";

function heading(title: string, problem?: string) {
  return html`<h2 class="slicer-page-subtitle">${title}</h2>
    ${problem ? html`<p class="slicer-page-material-alert" role="alert" tabindex="-1" .autofocus=${true}>${problem}</p>` : nothing}`;
}

export class MaterialDialogs {
  readonly #dialog: PartDialog;
  #pending: symbol | undefined;

  constructor(host: HTMLElement) {
    this.#dialog = new PartDialog(host, () => {
      if (!this.#pending) this.close();
    });
    this.#dialog.element.setAttribute("data-material", "");
  }

  close = () => {
    this.#pending = undefined;
    this.#dialog.close();
  };

  route(opener: HTMLElement, editor: MaterialEditor) {
    this.close();
    this.#dialog.opener = opener;
    const title = `Material routing · Plate ${editor.plateNumber}`;
    const draft = new MaterialRouting(editor);
    const save = () => void this.#commit(editor, title, () => editor.save(draft.routes, draft.supports), show);
    const review = (index: number, trigger: "tool" | "review") => {
      const label = `Review uses of filament ${index + 1}`;
      const resume = () => {
        show();
        this.#dialog.element.querySelector<HTMLElement>(`[data-${trigger}="${index}"]`)?.focus();
      };
      const unassign = () => {
        draft.routes[index] = null;
        resume();
      };
      this.#dialog.show(label, html`${heading(label)}${draft.review(index, resume, unassign)}`);
    };
    const show = (problem?: string) => {
      this.#dialog.show(
        title,
        html`${heading(title, problem)}
          ${draft.view(show, review)}
          <div class="slicer-page-plate-dialog-actions slicer-page-material-actions">
            <button type="button" data-action="secondary" @click=${this.close}>Back</button>
            <button type="button" data-action="primary" @click=${save}>Done</button>
          </div>`,
      );
      // Set the selected values after Lit has inserted all options, including unavailable ones.
      for (const field of this.#dialog.element.querySelectorAll<HTMLSelectElement>("select[data-route]")) {
        field.value = field.dataset["route"] ?? "";
      }
    };
    show();
  }

  assign(opener: HTMLElement, editor: MaterialEditor, ref: PartRef, name: string, inherited: number) {
    this.close();
    this.#dialog.opener = opener;
    const title = "Paint · Color";
    const assign = (index: number) => void this.#commit(editor, title, () => editor.assign(ref, index), show);
    const show = (problem?: string) => {
      this.#dialog.show(
        title,
        html`${heading(title, problem)}
          ${paintColor(editor, name, inherited, assign)}
          <div class="slicer-page-plate-dialog-actions slicer-page-material-actions">
            <button type="button" data-action="secondary" @click=${this.close}>Cancel</button>
          </div>`,
      );
    };
    show();
  }

  async #commit(
    editor: MaterialEditor,
    title: string,
    save: () => Promise<string | null>,
    retry: (problem: string) => void,
  ) {
    if (!editor.current()) return retry("The plate changed. Close and reopen to see its current filaments.");
    this.#dialog.show(title, html`${heading(title)}<p role="status">Saving changes…</p>`);
    const pending = Symbol();
    this.#pending = pending;
    const problem = await save().catch(() => "Couldn’t save this change. Try again.");
    if (this.#pending !== pending) return;
    this.#pending = undefined;
    if (problem === null) this.close();
    else retry(problem);
  }
}
