import { html, LitElement } from "lit";
import "./save-file.css";

// Test publication: ask for the file and say where it is now; do not reuse the owner's element or its requests.
class StandInSaveFile extends LitElement {
  static override properties = { name: {}, extension: {}, summary: {}, give: { attribute: false } };

  declare name: string;
  declare extension: string;
  declare summary: string;
  declare give: () => Promise<Blob | undefined>;

  protected override createRenderRoot() {
    return this;
  }

  cancel = () => this.dispatchEvent(new CustomEvent("projects-save-cancel", { bubbles: true }));

  #name = ({ currentTarget: input }: Event) => {
    if (input instanceof HTMLInputElement) this.name = input.value;
  };

  #save = async () => {
    const file = await this.give();
    if (!file?.size) throw new Error("The page gave no file");
    const saved = {
      projectId: "station",
      projectTitle: "Weather station",
      fileId: "f1",
      revisionId: "r1",
      revision: 1,
    };
    const detail = { ...saved, fileName: `${this.name}.${this.extension}`, file };
    this.dispatchEvent(new CustomEvent("projects-file-saved", { bubbles: true, detail }));
  };

  protected override render() {
    return html`<p>${this.summary}</p>
      <input autofocus aria-label="Design name" .value=${this.name} @input=${this.#name} />
      <button type="button" @click=${this.#save}>Save to project</button>
      <button type="button" @click=${this.cancel}>Cancel</button>`;
  }
}

export { StandInSaveFile as element };
