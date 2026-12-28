import { html, LitElement, nothing, type PropertyValues } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { canRunCad } from "../../open/support";
import type { FileStatus, Refused } from "../../open/worker-side";
import picture from "./case-and-lid.svg?url&no-inline";
import "./start.css";

const reasons: Readonly<Record<Refused, string>> = {
  damaged: "The file is damaged.",
  "not-a-design": "It is not a CAD design.",
  "too-large": "It is larger than 512 MB.",
  failed: "CAD had a problem reading it.",
};

/** Where to start when no design is open. */
export class CadStart extends LitElement {
  static override properties = { status: { attribute: false }, isSupported: { attribute: false } };

  declare status: FileStatus | undefined;
  declare isSupported: boolean;

  constructor() {
    super();
    this.isSupported = canRunCad();
  }

  protected override createRenderRoot() {
    return this;
  }

  /** What was pressed is gone, so the focus goes to what took its place. */
  protected override updated(changed: PropertyValues<this>) {
    if (!changed.has("status") || !this.status) return;
    this.querySelector<HTMLElement>(this.status.reason ? "button" : "h2")?.focus();
  }

  #blank = () => this.dispatchEvent(new CustomEvent("cad-blank", { bubbles: true }));

  #choose = () => this.querySelector("input")?.click();

  #chosen = ({ currentTarget: input }: Event) => {
    if (!(input instanceof HTMLInputElement)) return;
    const [file] = input.files ?? [];
    // The same file can then be chosen again.
    input.value = "";
    if (file) this.dispatchEvent(new CustomEvent("cad-file", { bubbles: true, detail: file }));
  };

  #title(text: string) {
    return html`<h2 class="cad-start-title" id="cad-start-title" tabindex="-1">${text}</h2>`;
  }

  #unsupported() {
    return html`
      ${this.#title("This browser can’t run CAD.")}
      <p class="cad-start-note">Use a current version of Chrome, Edge, Firefox or Safari.</p>
      <a class="cad-start-link" href=${appHref("/library", this.ownerDocument)}>Go to Library</a>`;
  }

  #opening({ name }: FileStatus) {
    return html`
      ${this.#title("Opening design…")}
      <p class="cad-start-note">${name}</p>
      <progress class="cad-start-progress" aria-label="Opening ${name}"></progress>`;
  }

  #refused(name: string, reason: Refused) {
    return html`
      <div class="cad-start-refused" role="alert">
        ${this.#title(`${name} can’t be opened.`)}
        <p class="cad-start-note">${reasons[reason]}</p>
      </div>
      <button type="button" data-action="primary" @click=${this.#choose}>Choose another file</button>`;
  }

  #choices() {
    return html`
      <div class="cad-start-picture"><img src=${picture} alt="" width="139" height="128" /></div>
      ${this.#title("Start a design")}
      <div class="cad-start-choices">
        <button type="button" data-action="primary" @click=${this.#blank}>Blank design</button>
        <button type="button" data-action="secondary" @click=${this.#choose}>From this device</button>
      </div>`;
  }

  #content() {
    const { status } = this;
    if (!this.isSupported) return this.#unsupported();
    if (!status) return this.#choices();
    return status.reason ? this.#refused(status.name, status.reason) : this.#opening(status);
  }

  protected override render() {
    return html`
      <header class="cad-start-bar"><h1 class="cad-start-app" tabindex="-1">CAD</h1></header>
      <section class="cad-start-card" aria-labelledby="cad-start-title">
        ${this.#content()}
        ${
          this.isSupported
            ? html`<input type="file" accept=".cad" hidden aria-label="CAD design" @change=${this.#chosen} />`
            : nothing
        }
      </section>`;
  }
}

export { CadStart as element };
