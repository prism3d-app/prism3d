import type { OpenSession, SessionState } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing, type ReactiveController, svg } from "lit";
import { appHref } from "../app-path";
import type { SidebarTooltips } from "./tooltips";
import "./open-work.css";

/** A session as the frame shows it. */
export interface RunningWork extends Pick<OpenSession, "name" | "address" | "state"> {
  /** The address of the child destination that shows the session, not its display label or group. */
  readonly destination: string;
}

type Host = LitElement & { readonly current: string | null };

const states: Readonly<Record<SessionState, string>> = {
  open: "Design open",
  working: "Agent working",
  stopped: "Agent stopped · Error",
};

const badges: Readonly<Record<SessionState, string | undefined>> = {
  open: undefined,
  working: "M18 14.5V18L20.5 19.5",
  stopped: "M18 14.5V18.5M18 21V21.2",
};

function icon(state: SessionState) {
  const badge = badges[state];
  return svg`<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d="M11 22.5L2 17.5V7.5L11 2.5L20 7.5V17.5L11 22.5ZM20 7.5L11 12.5M11 12.5L2 7.5M11 12.5V22.5" />
    ${badge && svg`<circle class="open-work-badge" cx="18" cy="18" r="7" /><path class="open-work-sign" d=${badge} />`}
  </svg>`;
}

const summary = ({ name, state }: RunningWork) => `${name} · ${states[state]}`;

/** Work that keeps running: a link back to it in the sidebar, and only its status at phone width. */
export class OpenWorkView implements ReactiveController {
  #items: readonly RunningWork[] = [];
  /** The address of the session whose change was last read out. */
  #announced: string | undefined;

  constructor(
    private readonly frame: Host,
    private readonly tips: SidebarTooltips,
    private readonly currentDestination: () => string,
  ) {
    frame.addController(this);
  }

  show(items: readonly RunningWork[]) {
    if (JSON.stringify(items) === JSON.stringify(this.#items)) return;
    const changed = items.find(({ address, state }) =>
      this.#items.some((shown) => shown.address === address && shown.state !== state),
    );
    if (changed) this.#announced = changed.address;
    this.#items = items;
    this.frame.requestUpdate();
  }

  /** The current child destination reads out its own session. */
  hostUpdate() {
    if (!this.#elsewhere.some(({ address }) => address === this.#announced)) this.#announced = undefined;
  }

  /** The frame has no current section while access is not verified. */
  get #shown() {
    return this.#items.length > 0 && this.frame.current !== null;
  }

  get #elsewhere() {
    const current = this.currentDestination();
    return this.#items.filter(({ destination }) => destination !== current);
  }

  links(collapsed: boolean) {
    return this.#elsewhere.map((item) => this.#link(item, collapsed));
  }

  #link(item: RunningWork, collapsed: boolean) {
    const { name, address, state } = item;
    const label = `Return to ${summary(item)}`;
    const id = `open-work ${address}`;
    const { tips } = this;
    return html`
      <a class="open-work-link" data-state=${state} href=${appHref(address, this.frame.ownerDocument)}
        aria-label=${label} data-sidebar-tooltip=${collapsed ? id : nothing}
        @pointerenter=${tips.enter} @pointerleave=${tips.leave} @focus=${tips.focus} @blur=${tips.blur}
        @pointerdown=${tips.pointerDown}>
        ${icon(state)}
        <span class="open-work-text"><span class="open-work-name">${name}</span><span class="open-work-state">${states[state]}</span></span>
        ${collapsed ? tips.label(id, label) : nothing}
      </a>`;
  }

  /**
   * Present before anything changes, so that a screen reader reads the change. It stays, without its text, while
   * access is not verified, and then reads what changed in the meantime.
   */
  announcement() {
    if (!this.#items.length) return nothing;
    const item = this.#shown ? this.#items.find(({ address }) => address === this.#announced) : undefined;
    return html`<p class="open-work-announcement" role="status">${item ? summary(item) : nothing}</p>`;
  }

  /** Its page is not offered at phone width, so this leads nowhere. */
  status() {
    if (!this.#shown) return nothing;
    return html`<div class="open-work-status">${this.#items.map(
      ({ name, state }) => html`
      <div class="open-work-row" data-state=${state}>
        ${icon(state)}
        <div class="open-work-text">
          <span class="open-work-name">${name}</span>
          <span class="open-work-state">${states[state]} · Widen this window to return.</span>
        </div>
      </div>`,
    )}</div>`;
  }
}
