import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { Confirmation } from "../people/confirmation";
import { LocalSettingsSection, type SectionSession, SettingsReadError, signIn } from "../sign-in/session";
import { type BrowserList, browsers, type Outcome, type Review, revoke, type Target } from "./api";
import { inventory, notice, overview, passkeyAdvice, question } from "./view";
import "./browsers.css";

type State =
  | { readonly kind: "idle" }
  | { readonly kind: "review" | "sending"; readonly review: Review }
  | { readonly kind: "result"; readonly outcome: Outcome };

export class SettingsBrowsers extends LocalSettingsSection {
  static override properties = { ...LocalSettingsSection.properties, summary: { attribute: false } };
  declare summary: boolean | undefined;
  private readonly list = new ResourceController<BrowserList>(this);
  private readonly confirmation = new Confirmation(this);
  private lease: SectionSession | undefined;
  private state: State = { kind: "idle" };

  protected override willUpdate() {
    const lease = this.settings?.visible ? this.sectionSession() : undefined;
    if (lease?.session !== this.lease?.session) this.reset(lease);
    if (this.state.kind === "review" && this.state.review.list !== this.ready) this.cancel();
  }

  override disconnectedCallback() {
    this.reset(undefined);
    super.disconnectedCallback();
  }

  private reset(lease: SectionSession | undefined) {
    this.confirmation.dismiss();
    this.state = { kind: "idle" };
    this.lease = lease;
    this.list.use(lease?.runtime, lease ? browsers : undefined);
  }

  private get ready() {
    const value = this.list.value;
    return value?.status === "ready" && !value.refreshing ? value.data : undefined;
  }

  private get lost() {
    const value = this.list.value;
    return (
      (value?.status === "failed" && value.error instanceof SettingsReadError && value.error.status === 401) ||
      (this.state.kind === "result" && this.state.outcome === "lost")
    );
  }

  protected override updated() {
    if (this.lost && this.settings && this.isCurrent(this.lease)) signIn(this.ownerDocument, this.settings);
  }

  private ask = (event: Event, target: Target) => {
    const list = this.ready;
    if (!list || this.state.kind === "sending") return;
    this.confirmation.ask(event);
    this.state = { kind: "review", review: { list, target } };
    this.requestUpdate();
  };

  private cancel = () => {
    this.confirmation.dismiss();
    this.state = { kind: "idle" };
    this.requestUpdate();
  };

  private async confirm() {
    const { lease, state } = this;
    if (!lease || !this.isCurrent(lease) || state.kind !== "review" || state.review.list !== this.ready) return;
    this.state = { kind: "sending", review: state.review };
    this.requestUpdate();
    const outcome = await lease.runtime.mutate(revoke, state.review).catch(() => "unconfirmed" as const);
    if (lease !== this.lease || !this.isCurrent(lease)) return;
    this.confirmation.dismiss();
    this.state = { kind: "result", outcome };
    this.requestUpdate();
    // The opener may no longer exist after a successful sign-out or a stale review.
    this.querySelector<HTMLElement>("#signed-in-browsers")?.focus();
  }

  private dialog() {
    const { state } = this;
    if (state.kind !== "review" && state.kind !== "sending") return nothing;
    return this.confirmation.view(
      "people",
      {
        ...question(state.review.target),
        kind: "primary",
        waiting: "Signing out…",
        busy: state.kind === "sending",
        notice: undefined,
        cancel: this.cancel,
        confirm: () => void this.confirm(),
      },
      true,
    );
  }

  private contents() {
    const list = this.ready;
    if (list) return this.summary ? overview(list) : inventory(list, this.ask);
    if (this.list.value?.status === "failed") {
      return html`<p class="banner" role="alert" data-code="browsers_unread">Could not load signed-in browsers.</p>
        <div><button type="button" data-action="primary" @click=${() => this.list.retry()}>Try again</button></div>`;
    }
    return html`<p class="quiet" role=${!this.summary && this.state.kind === "idle" ? "status" : nothing} data-code="loading">
      Loading signed-in browsers…</p>`;
  }

  protected override render() {
    if (!this.lease || this.lost) return nothing;
    const shared = !this.lease.session.remembered || this.ready?.current.mode === "shared";
    if (!this.summary) return this.browserCards(shared);
    return html`<section class="settings-page-browser-list" aria-labelledby="settings-browser-heading">
        <h3 id="settings-browser-heading">${shared ? "This browser" : "Signed-in browsers"}</h3>
        ${this.contents()}
      </section>`;
  }

  private browserCards(shared: boolean) {
    const { state } = this;
    return html`<div class="settings-page-browser-cards">
      <section class="settings-page-card" id="signed-in-browsers" tabindex="-1" aria-labelledby="settings-browser-heading">
        <h2 id="settings-browser-heading" class="settings-page-card-title">Signed-in browsers</h2>
        ${
          shared
            ? nothing
            : html`<p class="quiet">Labels show how you signed in, not which device you used.
          Several browsers can use the same passkey.</p>`
        }
        ${state.kind === "result" && state.outcome !== "lost" ? notice(state.outcome) : nothing}
        ${this.contents()}
      </section>
      ${shared ? nothing : passkeyAdvice()}
    </div>${this.dialog()}`;
  }
}

customElements.define("settings-browsers", SettingsBrowsers);
