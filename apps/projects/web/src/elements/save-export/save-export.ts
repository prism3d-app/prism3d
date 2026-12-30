import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { type ExportOutcome, type NewExport, type SaveExport, saveExport, type Target } from "../../intake/save-export";
import type { SavedFile } from "../../project-files/saved-file";
import { newId } from "../../screen/id";
import "./save-export.css";

type Step = "idle" | "saving" | "saved" | "failed";

/** A file whose answer never came, and where it was sent. */
interface Unanswered {
  readonly given: Blob;
  readonly id: string;
  readonly to: Target;
}

/**
 * Saves a file that a page exported into the project of the revision it was made from, and says how that went. A file
 * of the same name there gets a new revision. Any other name starts a file. The page gives the file and its name, puts
 * this where the answer is to be read and calls `save`. It keeps this while the same export is open, so that a try
 * whose answer never came is found again.
 */
export class ProjectsSaveExport extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    give: { attribute: false },
    from: { attribute: false },
    name: {},
    tool: {},
    settings: {},
    step: { state: true },
  };

  declare runtime: BrowserRuntime | undefined;
  /** The exported file as the page has it now, or undefined when there is none. */
  declare give: (() => Promise<Blob | undefined>) | undefined;
  /** The revision that the file was made from. */
  declare from: SavedFile | undefined;
  /** The name of the file in the project, such as “Sensor case.3mf”. */
  declare name: string;
  /** The program that made the file, and how. Projects shows both with what the file was made from. */
  declare tool: string;
  declare settings: string | undefined;
  declare step: Step;
  #message: string | undefined;
  #saved: SavedFile | undefined;
  #unanswered: Unanswered | undefined;

  constructor() {
    super();
    this.name = "";
    this.tool = "";
    this.step = "idle";
  }

  protected override createRenderRoot() {
    return this;
  }

  /** The page shows another export, so what was said about the last one is gone. */
  reset() {
    if (this.step !== "saving") this.step = "idle";
  }

  /** Resolves to where the file is now, or to undefined when it was not saved. */
  async save(): Promise<SavedFile | undefined> {
    const { from, name } = this;
    if (!from || !name || this.step === "saving") return undefined;
    this.step = "saving";
    const given = await this.give?.();
    const outcome: ExportOutcome = given ? await this.#send(given, from, name) : { status: "failed", message: unread };
    if (outcome.status === "failed") {
      this.#message = outcome.message;
      this.step = "failed";
      return undefined;
    }
    this.#saved = outcome.saved;
    this.step = "saved";
    this.dispatchEvent(new CustomEvent("projects-export-saved", { bubbles: true, detail: outcome.saved }));
    return outcome.saved;
  }

  async #send(given: Blob, from: SavedFile, name: string) {
    const earlier = this.#unanswered?.given === given ? this.#unanswered : undefined;
    const id = earlier?.id ?? newId();
    const { tool, settings } = this;
    const save: NewExport = { id, file: new File([given], name), from, tool, settings, earlier: earlier?.to };
    const outcome = await this.#mutate(save);
    const sent = outcome.status === "failed" ? outcome.sent : undefined;
    this.#unanswered = sent && { given, id, to: sent };
    return outcome;
  }

  async #mutate(save: NewExport): Promise<ExportOutcome> {
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    const input: SaveExport = { project: save.from.projectId, save, sent: save.earlier };
    try {
      return await runtime.mutate(saveExport, input);
    } catch {
      // Access changed on the way, so the answer was thrown away. The file may be there.
      return { status: "failed", sent: input.sent };
    }
  }

  protected override render() {
    const { from, step } = this;
    if (!from || step === "idle") return nothing;
    if (step === "saving") return note(`Saving ${this.name} to ${from.projectTitle}…`);
    const saved = this.#saved;
    if (step === "saved" && saved)
      return note(`Saved ${saved.fileName} to ${saved.projectTitle} as revision ${saved.revision}.`);
    const why = this.#message ?? "The connection to Library was interrupted. Check the connection and try again.";
    return html`<p class="projects-save-export-note projects-save-export-failed" role="alert">
      ${this.name} was not saved. ${why}
    </p>`;
  }
}

const unread = "The file couldn’t be read.";
const note = (text: string) => html`<p class="projects-save-export-note" role="status">${text}</p>`;

export { ProjectsSaveExport as element };
