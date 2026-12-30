import { html, LitElement, nothing } from "lit";
import "./save-export.css";

interface From {
  readonly projectId: string;
  readonly projectTitle: string;
}

// Test publication: take the exported file and say where it is now; do not reuse the owner's element or its requests.
class StandInSaveExport extends LitElement {
  static override properties = {
    from: { attribute: false },
    give: { attribute: false },
    name: {},
    said: { state: true },
  };

  declare from: From;
  declare give: () => Promise<Blob | undefined>;
  declare name: string;
  declare said: string;

  protected override createRenderRoot() {
    return this;
  }

  reset() {
    this.said = "";
  }

  async save() {
    const file = await this.give();
    if (!file?.size) throw new Error("The page gave no file");
    const { projectId, projectTitle } = this.from;
    this.said = `Saved ${this.name} to ${projectTitle} as revision 1.`;
    return { projectId, projectTitle, fileId: "f2", revisionId: "e1", revision: 1, fileName: this.name };
  }

  protected override render() {
    return this.said ? html`<p role="status">${this.said}</p>` : nothing;
  }
}

export { StandInSaveExport as element };
