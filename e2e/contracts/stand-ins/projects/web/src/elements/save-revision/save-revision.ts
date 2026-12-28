import { html, LitElement } from "lit";
import "./save-revision.css";

interface From {
  readonly revision: number;
  readonly fileName: string;
}

// Test publication: ask once and say which revision it is now; do not reuse the owner's element or its requests.
class StandInSaveRevision extends LitElement {
  static override properties = { from: { attribute: false }, give: { attribute: false } };

  declare from: From;
  declare give: () => Promise<Blob | undefined>;

  protected override createRenderRoot() {
    return this;
  }

  /** The page asks for the save. Here it waits for the person, so that the dialog can be looked at. */
  save = () => this.requestUpdate();

  cancel = () => this.dispatchEvent(new CustomEvent("projects-save-cancel", { bubbles: true }));

  #save = async () => {
    const file = await this.give();
    if (!file?.size) throw new Error("The page gave no file");
    const { revision } = this.from;
    const detail = { ...this.from, revisionId: `r${revision + 1}`, revision: revision + 1, file };
    this.dispatchEvent(new CustomEvent("projects-file-saved", { bubbles: true, detail }));
  };

  protected override render() {
    return html`<p>${this.from.fileName} from revision ${this.from.revision}</p>
      <button type="button" autofocus @click=${this.#save}>Save it</button>
      <button type="button" @click=${this.cancel}>Cancel</button>`;
  }
}

export { StandInSaveRevision as element };
