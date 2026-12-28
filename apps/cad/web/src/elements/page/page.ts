import { type BrowserRuntime, type OpenSession, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { EMPTY_DESIGN } from "../../design/design";
import { OpenDesign } from "../../open/open-design";
import "./page.css";

const isDesign = (session: OpenSession): session is OpenDesign => session instanceof OpenDesign;

/** Shows the design that is open, or where to start one. The design keeps running when this page is left. */
export class CadPage extends LitElement {
  /** Defaults to the runtime installed by the release host. */
  runtime?: BrowserRuntime;
  #design: OpenDesign | undefined;
  #screen: HTMLElement | undefined;
  #loading: symbol | undefined;
  #hasFailed = false;
  #unwatch: (() => void) | undefined;

  constructor() {
    super();
    this.addEventListener("cad-blank", this.#startBlank);
    this.addEventListener("cad-close", this.#close);
  }

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#unwatch = this.#work.subscribe(this.#follow);
    // The host takes the page away while it checks access, and then puts the same one back.
    if (this.#screen && this.#design === this.#work.find(isDesign)) return;
    void this.#show();
  }

  override disconnectedCallback() {
    this.#unwatch?.();
    this.#loading = undefined;
    super.disconnectedCallback();
  }

  get #runtime() {
    return this.runtime ?? runtimeFor(this.ownerDocument);
  }

  get #work() {
    return this.#runtime.openWork;
  }

  #startBlank = () => this.#work.hold(new OpenDesign("Untitled design", EMPTY_DESIGN));

  #close = () => {
    if (this.#design) this.#work.close(this.#design);
  };

  #follow = () => {
    if (this.#design !== this.#work.find(isDesign)) void this.#show();
  };

  #show = async () => {
    const loading = Symbol("screen");
    this.#loading = loading;
    this.#design = this.#work.find(isDesign);
    this.ownerDocument.title = this.#design ? `${this.#design.name} · CAD` : "CAD";
    let screen: HTMLElement | undefined;
    try {
      screen = await this.#runtime.place("cad", this.#design ? "cad-editor" : "cad-start");
    } catch (error) {
      console.error(error);
    }
    if (this.#loading !== loading) return;
    if (screen && this.#design) Object.assign(screen, { design: this.#design });
    const hadFocus = this.contains(this.ownerDocument.activeElement);
    this.#screen = screen;
    this.#hasFailed = !screen;
    this.requestUpdate();
    await this.updateComplete;
    if (hadFocus) await this.#focusHeading();
  };

  /** What had the focus is gone, so a screen reader would otherwise start again from the top of the document. */
  async #focusHeading() {
    if (this.#screen instanceof LitElement) await this.#screen.updateComplete;
    this.querySelector<HTMLElement>("h1")?.focus();
  }

  protected override render() {
    if (this.#screen) return this.#screen;
    if (!this.#hasFailed) return nothing;
    return html`
      <section class="cad-page-failed" role="alert">
        <h1 class="cad-page-title" tabindex="-1">CAD could not be loaded</h1>
        <button type="button" data-action="primary" @click=${this.#show}>Try again</button>
      </section>`;
  }
}

export { CadPage as element };
