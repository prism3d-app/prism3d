import { type BrowserRuntime, type OpenSession, ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { ScreenSize } from "../../../../../../shared/web/src/screen-size";
import { EMPTY_DESIGN } from "../../design/design";
import { type Draft, discardDraft } from "../../drafts/drafts";
import { Editing } from "../../open/editing";
import { OpenDesign } from "../../open/open-design";
import { fromBrowser, fromDevice, fromLibrary, type Opening } from "../../open/opening";
import { currentProfile, type FileStatus, nameOf, type SavedDesign, whileSameAccess } from "../../open/saved-design";
import { settled } from "../../open/settled";
import { Confirm, closing, discarding, resuming } from "./confirm";
import { type Changes, changesTo, interrupted } from "./resume";
import { SaveDialog } from "./save-dialog";
import { tooNarrow } from "./too-narrow";
import "./page.css";

/** An unsaved design already has the name of a design, and any other file ends in `.cad`. */
const titleOf = ({ name, isDraft }: FileStatus) => (isDraft ? name : nameOf(name));

const isDesign = (session: OpenSession): session is OpenDesign => session instanceof OpenDesign;

/**
 * Shows the design that is open, or where to start one. The design keeps running when this page is left. The release
 * names itself for the window title in the `product` attribute.
 */
export class CadPage extends LitElement {
  /** Defaults to the runtime installed by the release host. */
  runtime?: BrowserRuntime;
  readonly #session = new ResourceController<string>(this);
  #design: OpenDesign | undefined;
  #screen: HTMLElement | undefined;
  #loading: symbol | undefined;
  /** The design whose last change is awaited before it closes. */
  #closing: OpenDesign | undefined;
  #hasFailed = false;
  #unwatch: (() => void) | undefined;
  readonly #confirm = new Confirm(this);
  readonly #saving = new SaveDialog(this, () => {
    this.#nameWindow();
    // The Save button had the focus, and it is gone.
    void this.#focusHeading();
  });
  readonly #size = new ScreenSize(this, () => this.#fit());

  constructor() {
    super();
    this.addEventListener("cad-blank", this.#startBlank);
    this.addEventListener("cad-file", this.#openFile);
    this.addEventListener("cad-saved", this.#openSaved);
    this.addEventListener("cad-draft", this.#openDraft);
    this.addEventListener("cad-discard", this.#discard);
    this.addEventListener("cad-save", this.#save);
    this.addEventListener("cad-close", this.#close);
    this.addEventListener("cad-edit", this.#edit);
  }

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#session.use(this.#runtime, currentProfile);
    this.#unwatch = this.#work.subscribe(this.#follow);
  }

  override disconnectedCallback() {
    this.#unwatch?.();
    this.#loading = undefined;
    this.#confirm.close();
    this.#saving.close();
    super.disconnectedCallback();
  }

  /** A design that is open keeps running while the window is too narrow to show it. */
  #fit() {
    // The host leaves out its padding around a page with this attribute.
    this.toggleAttribute("data-fill", !this.#size.isPhone);
    // The host takes the page away while it checks access, and then puts the same one back.
    if (this.#screen && this.#design === this.#work.find(isDesign)) return this.#resumeSaving();
    if (!this.#size.isPhone) void this.#show();
  }

  get #runtime() {
    return this.runtime ?? runtimeFor(this.ownerDocument);
  }

  get #work() {
    return this.#runtime.openWork;
  }

  #startBlank = () => {
    const profile = this.#runtime.session?.access.profile;
    if (!profile) return;
    const origin = { profile, editing: new Editing(this.#runtime) };
    this.#work.hold(new OpenDesign("Untitled design", EMPTY_DESIGN, origin));
  };

  #openFile = ({ detail: file }: CustomEvent<File>) =>
    this.#open(fromDevice(this.#runtime, file, this.#runtime.session?.access.profile));

  #openDraft = ({ detail: draft }: CustomEvent<Draft>) => this.#open(fromBrowser(this.#runtime, draft));

  #openSaved = async ({ detail: saved }: CustomEvent<SavedDesign>) => {
    const open = () => void this.#open(fromLibrary(this.#runtime, saved, this.#runtime.session?.access.profile));
    const isAllowed = whileSameAccess(this.#runtime);
    const changes = await changesTo(this.#runtime, saved);
    if (!isAllowed()) return;
    if (changes) this.#offer(changes, open);
    else open();
  };

  /** Goes on with changes that this browser kept, unless the person would rather not. */
  #offer(changes: Changes, decline?: () => void) {
    if (!this.isConnected || this.#design) return;
    this.#confirm.ask(
      resuming(changes, changes.saved),
      () => void this.#open(fromBrowser(this.#runtime, changes)),
      decline,
    );
  }

  #discard = ({ detail: draft }: CustomEvent<Draft>) =>
    this.#confirm.ask(discarding(draft), () => void discardDraft(draft.id).catch((error) => console.error(error)));

  /** Goes on when the page is left, as a design that is open does. */
  async #open({ status, read }: Opening) {
    const screen = this.#screen;
    const tell = (status: FileStatus | undefined) => screen && Object.assign(screen, { status });
    const isAllowed = whileSameAccess(this.#runtime);
    tell(status);
    const given = await read();
    if (!isAllowed()) return tell(undefined);
    if (typeof given === "string") return tell({ ...status, reason: given });
    const { file, ...origin } = given;
    const design = new OpenDesign(titleOf(status), file, origin);
    const reason = await design.opened;
    // Another visit can have opened one in the meantime.
    if (!reason && isAllowed() && !this.#work.find(isDesign)) return this.#work.hold(design);
    design.close();
    tell(reason && isAllowed() ? { ...status, reason } : undefined);
  }

  #save = () => {
    const design = this.#design;
    if (design) void this.#saving.open(this.#runtime, design, () => this.isConnected && this.#design === design);
  };

  /** The person who had the design has finished. Own changes go on from where they were. */
  #edit = async ({ detail: newer }: CustomEvent<SavedDesign | undefined>) => {
    const design = this.#design;
    if (!design) return;
    if (!newer || !design.isSaved) return design.editing?.start();
    this.#work.close(design);
    await this.updateComplete;
    void this.#open(fromLibrary(this.#runtime, newer, this.#runtime.session?.access.profile));
  };

  #resumeSaving() {
    if (this.#design && !this.#size.isPhone) this.#saving.resume(this.#design);
  }

  #close = async () => {
    const design = this.#design;
    if (!design || this.#closing === design) return;
    const close = () => this.#work.close(design);
    this.#closing = design;
    const isKept = await settled(design);
    this.#closing = undefined;
    // It can be closed, or the page left, in the meantime.
    if (!this.isConnected || this.#design !== design) return;
    if (isKept) return close();
    this.#confirm.ask(closing(design.name), close);
  };

  #follow = () => {
    if (!this.#size.isPhone && this.#design !== this.#work.find(isDesign)) void this.#show();
  };

  #nameWindow() {
    this.ownerDocument.title = [this.#design?.name, "CAD", this.getAttribute("product")].filter(Boolean).join(" · ");
  }

  #show = async () => {
    const loading = Symbol("screen");
    this.#loading = loading;
    this.#design = this.#work.find(isDesign);
    this.#nameWindow();
    let screen: HTMLElement | undefined;
    try {
      screen = await this.#runtime.place("cad", this.#design ? "cad-editor" : "cad-start");
    } catch (error) {
      console.error(error);
    }
    if (this.#loading !== loading) return;
    if (screen) Object.assign(screen, this.#given());
    const hadFocus = this.contains(this.ownerDocument.activeElement);
    this.#screen = screen;
    this.#hasFailed = !screen;
    this.requestUpdate();
    await this.updateComplete;
    if (hadFocus) await this.#focusHeading();
    this.#resumeSaving();
    if (screen && !this.#design) await this.#offerInterrupted(screen);
  };

  async #offerInterrupted(start: HTMLElement) {
    const changes = await interrupted(this.#runtime);
    if (changes && this.#screen === start) this.#offer(changes);
  }

  /** What the screen needs. */
  #given() {
    const runtime = this.#runtime;
    if (!this.#design) return { runtime };
    return { runtime, design: this.#design, canSave: Boolean(runtime.session && runtime.apiBase("projects")) };
  }

  /** What had the focus is gone, so a screen reader would otherwise start again from the top of the document. */
  async #focusHeading() {
    if (this.#screen instanceof LitElement) await this.#screen.updateComplete;
    this.querySelector<HTMLElement>("h1")?.focus();
  }

  protected override render() {
    if (!this.#runtime.session) return nothing;
    if (this.#size.isPhone) return tooNarrow(this.ownerDocument);
    if (this.#screen) return this.#screen;
    if (!this.#hasFailed) return nothing;
    return html`
      <section class="cad-page-failed" role="alert">
        <h1 class="cad-page-title" tabindex="-1">CAD could not be loaded</h1>
        <button type="button" data-action="primary" @click=${this.#show}>Try again</button>
      </section>`;
  }
}

declare global {
  interface HTMLElementEventMap {
    "cad-file": CustomEvent<File>;
    "cad-saved": CustomEvent<SavedDesign>;
    "cad-edit": CustomEvent<SavedDesign | undefined>;
    "cad-draft": CustomEvent<Draft>;
    "cad-discard": CustomEvent<Draft>;
  }
}

export { CadPage as element };
