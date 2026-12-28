import { type OpenSession, runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement } from "lit";
import { appPath } from "../../../../../../../shared/web/src/app-path";
import { DesignSession } from "./session";
import "./design.css";

const isDesign = (session: OpenSession): session is DesignSession => session instanceof DesignSession;

class Design extends LitElement {
  #session: DesignSession | undefined;
  #unsubscribe: (() => void) | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#show(this.#work.find(isDesign));
  }

  override disconnectedCallback() {
    this.#unsubscribe?.();
    super.disconnectedCallback();
  }

  get #work() {
    return runtimeFor(this.ownerDocument).openWork;
  }

  #show(session: DesignSession | undefined) {
    this.#unsubscribe?.();
    this.#session = session;
    this.#unsubscribe = session?.subscribe(() => this.requestUpdate());
    this.requestUpdate();
  }

  #open = () => {
    const session = new DesignSession(appPath(this.ownerDocument));
    this.#work.hold(session);
    this.#show(session);
  };

  #close = () => {
    if (this.#session) this.#work.close(this.#session);
    this.#show(undefined);
  };

  protected override render() {
    const session = this.#session;
    if (!session) return html`<button type="button" @click=${this.#open}>Open design</button>`;
    const { run = "", beats = 0, state = "open" } = session.snapshot ?? {};
    return html`
      <button type="button" @click=${() => session.send("working")}>Start work</button>
      <button type="button" @click=${() => session.send("open")}>Finish work</button>
      <button type="button" @click=${() => session.send("stopped")}>Stop with an error</button>
      <button type="button" @click=${this.#close}>Close design</button>
      <output aria-label="Design" data-run=${run} data-beats=${beats} data-state=${state}>${state}</output>
    `;
  }
}

export { Design as element };
