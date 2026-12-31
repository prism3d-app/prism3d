import type { SavedRevision } from "@prism3d/shared/library";
import { type BrowserRuntime, ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { LitElement, type PropertyValues } from "lit";
import { type NewFile, type SaveOutcome, saveNewFile } from "../../intake/save-new-file";
import type { SavedFile } from "../../project-files/saved-file";
import { newId } from "../../screen/id";
import { type Library, libraryResource } from "../../screen/library";
import { confirmStep, type Destination, existingStep, failedStep, newStep, savingStep, startStep } from "./steps";
import "./save-file.css";

/** The file as the page has it now, or undefined when the page cannot make one. */
export type GiveFile = () => Promise<Blob | undefined>;
export interface DeviceCopy {
  readonly originalName: string;
  readonly credit?: string;
  readonly omitted: readonly string[];
  readonly blocked: boolean;
}

/** What `projects-file-saved` tells the page. `file` is the one it gave that is in Library now. */
export interface NewlySaved extends SavedFile {
  readonly file: Blob;
}

type Step = "start" | "existing" | "new" | "confirm" | "saving" | "failed";

/** What is wrong with the name, as Library would say it once the file is there. */
function nameProblem(name: string) {
  if (!name) return "Enter a name.";
  return /[/\\:]|^\./.test(name) ? "A name can’t start with a dot or contain / \\ or :." : undefined;
}

const steps = {
  start: startStep,
  existing: existingStep,
  new: newStep,
  confirm: confirmStep,
  saving: savingStep,
  failed: failedStep,
} as const;

/**
 * Saves a new file to a project that the person chooses or names. The page gives the file, places this in a dialog and
 * keeps it for as long as the same file is open: a try whose answer never came goes on from here. `noun` is what that
 * page calls the file, such as “design”. `summary` says what is in it.
 */
export class ProjectsSaveFile extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    give: { attribute: false },
    extension: {},
    noun: {},
    name: {},
    summary: {},
    deviceCopy: { attribute: false },
    derivedFrom: { attribute: false },
    isOwnDesign: { attribute: false },
    step: { state: true },
    hasTried: { state: true },
  };

  declare runtime: BrowserRuntime | undefined;
  declare give: GiveFile | undefined;
  declare extension: string;
  declare noun: string;
  declare name: string;
  declare summary: string;
  declare deviceCopy: DeviceCopy | undefined;
  declare derivedFrom: SavedRevision | undefined;
  /** The person made it here, so that its history can say so. */
  declare isOwnDesign: boolean;
  declare step: Step;
  /** A name was asked for, so say what is wrong with it. */
  declare hasTried: boolean;
  destination: Destination | undefined;
  message: string | undefined;
  readonly library = new ResourceController<Library>(this);
  readonly #ids = { id: newId(), entry: newId() };
  /** The first file whose try was never answered. */
  #unconfirmed: Blob | undefined;

  constructor() {
    super();
    this.noun = "file";
    this.name = "";
    this.summary = "";
    this.isOwnDesign = false;
    this.step = "start";
    this.hasTried = false;
  }

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("runtime")) this.library.use(this.#runtime, libraryResource());
  }

  /** What was pressed is gone, so the focus goes to what took its place. */
  protected override updated(changed: PropertyValues<this>) {
    if (changed.has("step")) this.querySelector<HTMLElement>("[autofocus], [data-focus]")?.focus();
  }

  get #runtime() {
    return this.runtime ?? runtimeFor(this.ownerDocument);
  }

  get fileName() {
    return `${this.name.trim()}.${this.extension}`;
  }

  get nameProblem() {
    return this.hasTried ? nameProblem(this.name.trim()) : undefined;
  }

  go(step: Step) {
    this.hasTried = false;
    this.step = step;
  }

  /** Goes on once the file has a name that Library takes. */
  goNamed(step: Step) {
    if (!nameProblem(this.name.trim())) return this.go(step);
    this.hasTried = true;
    this.querySelector("input")?.focus();
  }

  choose(destination: Destination) {
    this.destination = destination;
    this.go("confirm");
  }

  create(title: string) {
    if (this.deviceCopy) return this.choose({ title });
    this.destination = { title };
    void this.save();
  }

  /** The next time it starts again, unless an earlier try has to be settled first. Nothing stops a save on its way. */
  cancel = () => {
    if (this.step === "saving") return;
    if (!this.#unconfirmed) this.go("start");
    this.dispatchEvent(new CustomEvent("projects-save-cancel", { bubbles: true }));
  };

  save = async () => {
    const destination = this.#target();
    if (!destination || this.step === "saving" || this.deviceCopy?.blocked) return;
    this.destination = destination;
    this.go("saving");
    const current = await this.give?.();
    if (!current) return this.#fail(`This ${this.noun} is too large to save, or it couldn’t be read.`);
    // The ungrouped upload can resolve a lost reply only with the exact first file and ID.
    const given = this.derivedFrom ? (this.#unconfirmed ?? current) : current;
    this.#settled(await this.#send(given, destination), given, destination);
  };

  #target() {
    const from = this.derivedFrom;
    return from ? { id: from.projectId, title: from.projectTitle } : this.destination;
  }

  #settled(outcome: SaveOutcome, given: Blob, destination: Destination) {
    if (outcome.status === "failed") {
      this.#unconfirmed = outcome.isUnconfirmed ? (this.#unconfirmed ?? given) : undefined;
      return this.#fail(outcome.message);
    }
    const file = (outcome.isEarlier && this.#unconfirmed) || given;
    this.#unconfirmed = undefined;
    const { project: projectId, fileId, revision: revisionId } = outcome;
    const { fileName } = this;
    const detail = { projectId, projectTitle: destination.title, fileId, revisionId, revision: 1, fileName, file };
    this.dispatchEvent(new CustomEvent<NewlySaved>("projects-file-saved", { bubbles: true, detail }));
  }

  #fail(message: string | undefined) {
    this.message = message;
    this.go("failed");
  }

  async #send(given: Blob, { id, title }: Destination): Promise<SaveOutcome> {
    const save: NewFile = {
      ...this.#ids,
      file: new File([given], this.fileName),
      isOwnDesign: this.isOwnDesign,
      ...(this.derivedFrom && { derivedFrom: this.derivedFrom }),
      destination: id === undefined ? { title } : { project: id },
      isUnconfirmed: this.#unconfirmed !== undefined,
    };
    try {
      return await this.#runtime.mutate(saveNewFile, { save });
    } catch {
      // Access changed on the way, so the answer was thrown away.
      return { status: "failed", isUnconfirmed: true };
    }
  }

  protected override render() {
    return steps[this.step](this);
  }
}

export { ProjectsSaveFile as element };
