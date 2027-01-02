import { html, nothing } from "lit";
import type { OpenDesign } from "../../open/open-design";
import type { CadEditor } from "./editor";

interface Current {
  readonly open: OpenDesign;
  readonly number: number;
  readonly name: string;
}

type Notice = (Current & { readonly kind: "delete" }) | (Current & { readonly kind: "move"; readonly step: string });

/** Show a history action only while that edit is still current. */
export class StepActionNotice {
  #notice: Notice | undefined;

  constructor(private readonly host: CadEditor) {}

  show(notice: Notice) {
    this.#notice = notice;
    this.host.requestUpdate();
    if (notice.kind !== "delete") return;
    void this.host.updateComplete.then(() => {
      if (this.#current() === notice) this.host.querySelector<HTMLButtonElement>(".cad-editor-undo-delete")?.focus();
    });
  }

  clear() {
    this.#notice = undefined;
  }

  #current() {
    const notice = this.#notice;
    if (!notice || notice.open !== this.host.design) return undefined;
    return notice.open.shown.state.number === notice.number ? notice : undefined;
  }

  render() {
    const notice = this.#current();
    if (!notice) return nothing;
    return notice.kind === "move" ? moved(notice) : this.#deleted(notice);
  }

  #deleted(deleted: Extract<Notice, { kind: "delete" }>) {
    const { open, name } = deleted;
    const disabled = !open.shown.canUndo || open.agent.busy || !!open.editing?.readOnly;
    return html`<div class="cad-editor-message" role="status" aria-label="Step deleted">
      <h2 class="cad-editor-section-title">${name} was deleted</h2>
      <button type="button" class="cad-editor-undo-delete" data-action="secondary" ?disabled=${disabled}
        @click=${() => {
          if (this.#current() === deleted) open.undoIfCurrent(deleted.number);
        }}>Undo delete</button>
    </div>`;
  }
}

function moved({ open, number, name, step }: Extract<Notice, { kind: "move" }>) {
  const { state, view, isBuilding } = open.shown;
  const at = state.design.steps.findIndex(({ id }) => id === step);
  if (at < 0) return nothing;
  const previous = state.design.steps[at - 1];
  return html`<div class="cad-editor-message" role="status" aria-label="Step moved">
    <h2 class="cad-editor-section-title">${name} moved</h2>
    <p class="cad-editor-reason">Step ${String(at + 1).padStart(2, "0")}${previous ? ` · below ${previous.name}` : ""}</p>
    ${!isBuilding && view?.number === number ? html`<p class="cad-editor-reason">Later steps rebuilt.</p>` : nothing}
  </div>`;
}
