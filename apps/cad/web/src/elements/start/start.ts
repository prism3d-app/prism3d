import { libraryEditorChoices } from "@prism3d/shared/library";
import { type BrowserRuntime, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import type { Draft } from "../../drafts/drafts";
import { downloadHref, type FileStatus, profileOf, type SavedDesign } from "../../open/saved-design";
import { canRunCad } from "../../open/support";
import type { StepImportState } from "../page/step-import";
import picture from "./case-and-lid.svg?url&no-inline";
import { importCard } from "./step-card";
import { followDrafts, unsavedList } from "./unsaved";
import "./start.css";

type Reason = NonNullable<FileStatus["reason"]>;

const reasons: Readonly<Record<Reason, string>> = {
  damaged: "The file is damaged.",
  "not-a-design": "It is not a CAD design.",
  "too-large": "It is larger than 512 MB.",
  failed: "CAD had a problem reading it.",
  missing: "It is no longer in Library.",
  discarded: "It was discarded in another tab.",
  unavailable: "Library could not send it. Try again later.",
};

/** Where to start when no design is open. */
export class CadStart extends LitElement {
  static override properties = {
    runtime: { attribute: false },
    status: { attribute: false },
    stepImport: { attribute: false },
    isSupported: { attribute: false },
    chooser: { state: true },
    hasNoLibrary: { state: true },
    drafts: { state: true },
  };

  /** Defaults to the runtime installed by the release host. */
  declare runtime: BrowserRuntime | undefined;
  declare status: FileStatus | undefined;
  declare stepImport: StepImportState | undefined;
  declare isSupported: boolean;
  /** From Projects, while the person chooses a design in Library. */
  declare chooser: HTMLElement | undefined;
  declare hasNoLibrary: boolean;
  declare drafts: readonly Draft[];
  #unfollow: (() => void) | undefined;
  #profile: string | undefined;
  /** The focus was on a design in the list, which may be gone after this update. */
  #wasInList = false;

  constructor() {
    super();
    this.isSupported = canRunCad();
    this.hasNoLibrary = false;
    this.drafts = [];
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#follow();
  }

  override disconnectedCallback() {
    this.#unfollow?.();
    super.disconnectedCallback();
  }

  #follow() {
    this.#unfollow?.();
    const profile = profileOf(this.#runtime);
    // Until its own are read, nobody is shown another person's designs.
    if (profile !== this.#profile) this.drafts = [];
    this.#profile = profile;
    this.#unfollow = profile
      ? followDrafts(profile, (drafts) => {
          this.drafts = drafts;
        })
      : undefined;
  }

  protected override willUpdate(changed: PropertyValues<this>) {
    if (changed.has("runtime") && this.hasUpdated) this.#follow();
    if (changed.has("stepImport")) this.toggleAttribute("data-step-import", Boolean(this.stepImport));
    this.#wasInList = this.querySelector(".cad-start-drafts")?.contains(this.ownerDocument.activeElement) ?? false;
  }

  protected override createRenderRoot() {
    return this;
  }

  /** What was pressed is gone, so the focus goes to what took its place. */
  protected override updated(changed: PropertyValues<this>) {
    if (changed.has("chooser") && !this.chooser && !this.status) return this.#fromLibraryButton?.focus();
    if (changed.has("drafts")) this.#focusAfterDiscard();
    if (changed.has("stepImport")) {
      const step = this.stepImport;
      const selector = step?.phase === "reading" ? "h2" : step ? '[data-action="primary"]' : "[data-from-device]";
      if (step || changed.get("stepImport")) this.querySelector<HTMLElement>(selector)?.focus();
    }
    if (!changed.has("status") || !this.status) return;
    this.querySelector<HTMLElement>(this.status.reason ? "button" : "h2")?.focus();
  }

  #focusAfterDiscard() {
    const { activeElement, body } = this.ownerDocument;
    if (this.#wasInList && activeElement === body) this.querySelector<HTMLElement>("h2")?.focus();
  }

  get #runtime() {
    return this.runtime ?? runtimeFor(this.ownerDocument);
  }

  get #fromLibraryButton() {
    return this.querySelector<HTMLElement>("[data-from-library]");
  }

  #blank = () => this.dispatchEvent(new CustomEvent("cad-blank", { bubbles: true }));

  #choose = () => this.querySelector("input")?.click();

  #cancelStep = () => this.dispatchEvent(new Event("cad-step-cancel", { bubbles: true }));
  #acceptStep = () => this.dispatchEvent(new Event("cad-step-accept", { bubbles: true }));
  #stepKey = (event: KeyboardEvent) => {
    if (!this.stepImport || event.key !== "Escape") return;
    event.preventDefault();
    this.#cancelStep();
  };

  #chosen = ({ currentTarget: input }: Event) => {
    if (!(input instanceof HTMLInputElement)) return;
    const [file] = input.files ?? [];
    // The same file can then be chosen again.
    input.value = "";
    if (file) this.dispatchEvent(new CustomEvent("cad-file", { bubbles: true, detail: file }));
  };

  #fromLibrary = async () => {
    try {
      const chooser = await this.#runtime.place("projects", "projects-choose-file");
      this.chooser = Object.assign(chooser, {
        runtime: this.#runtime,
        choice: libraryEditorChoices.cad,
      });
      this.status = undefined;
    } catch (error) {
      console.error(error);
      this.hasNoLibrary = true;
    }
  };

  #closeLibrary = () => {
    this.chooser = undefined;
  };

  #chosenSaved = ({ detail }: CustomEvent<SavedDesign>) => {
    this.chooser = undefined;
    this.dispatchEvent(new CustomEvent("cad-saved", { bubbles: true, detail }));
  };

  #library(chooser: HTMLElement) {
    return html`
      <div class="cad-start-library" @projects-choose-cancel=${this.#closeLibrary}
        @projects-file-chosen=${this.#chosenSaved}>${chooser}</div>`;
  }

  #title(text: string) {
    return html`<h2 class="cad-start-title" id="cad-start-title" tabindex="-1">${text}</h2>`;
  }

  #unsupported() {
    return html`
      ${this.#title("This browser can’t run CAD.")}
      <p class="cad-start-note">Use a current version of Chrome, Edge, Firefox or Safari.</p>
      <a class="cad-start-link" href=${appHref("/workspace/library", this.ownerDocument)}>Go to Library</a>`;
  }

  #opening({ name, saved }: FileStatus) {
    return html`
      ${this.#title("Opening design…")}
      <p class="cad-start-note">${saved ? `${name} / ${saved.projectTitle} / Revision ${saved.revision}` : name}</p>
      <progress class="cad-start-progress" aria-label="Opening ${name}"></progress>`;
  }

  #back = () => {
    this.status = undefined;
  };

  #refused({ name, saved, isDraft }: FileStatus, reason: Reason) {
    const download = saved && reason !== "missing" ? downloadHref(this.#runtime, saved) : undefined;
    return html`
      <div class="cad-start-refused" role="alert" data-error=${reason}>
        ${this.#title(`${name} can’t be opened.`)}
        <p class="cad-start-note">${reasons[reason]}</p>
      </div>
      <div class="cad-start-choices">
        ${isDraft ? this.#backButton() : this.#anotherButton(Boolean(saved))}
        ${download ? html`<a class="cad-start-download" href=${download} download=${name}>Download</a>` : nothing}
      </div>
      ${this.#libraryProblem()}`;
  }

  #backButton() {
    return html`<button type="button" data-action="primary" @click=${this.#back}>Back</button>`;
  }

  #anotherButton(isSaved: boolean) {
    return html`
      <button type="button" data-action="primary" @click=${isSaved ? this.#fromLibrary : this.#choose}>
        Choose another file
      </button>`;
  }

  #libraryProblem() {
    if (!this.hasNoLibrary) return nothing;
    return html`<p class="cad-start-note" role="alert">Library could not be loaded. Reload the page to try again.</p>`;
  }

  #choices() {
    const hasProjects = this.#runtime.apiBase("projects") !== undefined;
    return html`
      <div class="cad-start-picture"><img src=${picture} alt="" width="139" height="128" /></div>
      ${this.#title("Start a design")}
      <div class="cad-start-choices">
        <button type="button" data-action="primary" @click=${this.#blank}>Blank design</button>
        ${
          hasProjects
            ? html`<button type="button" data-action="secondary" data-from-library @click=${this.#fromLibrary}>
              From Library
            </button>`
            : nothing
        }
        <button type="button" data-action="secondary" data-from-device @click=${this.#choose}>From this device</button>
      </div>
      ${this.#libraryProblem()} ${unsavedList(this.drafts)}`;
  }

  #content() {
    const { status, chooser } = this;
    if (!this.isSupported) return this.#unsupported();
    if (chooser) return this.#library(chooser);
    if (this.stepImport) return importCard(this.stepImport, this.#cancelStep, this.#acceptStep, this.#choose);
    if (!status) return this.#choices();
    return status.reason ? this.#refused(status, status.reason) : this.#opening(status);
  }

  protected override render() {
    return html`
      <header class="cad-start-bar"><h1 class="cad-start-app" tabindex="-1">CAD</h1></header>
      <section class="cad-start-card" ?data-library=${Boolean(this.chooser)} data-step-phase=${this.stepImport?.phase ?? nothing}
        aria-labelledby=${this.chooser ? nothing : "cad-start-title"} @keydown=${this.#stepKey}>
        ${this.#content()}
        ${
          this.isSupported
            ? html`<input type="file" accept=".cad,.step,.stp" hidden aria-label="CAD design" @change=${this.#chosen} />`
            : nothing
        }
      </section>`;
  }
}

declare global {
  interface HTMLElementEventMap {
    "projects-file-chosen": CustomEvent<SavedDesign>;
  }
}

export { CadStart as element };
