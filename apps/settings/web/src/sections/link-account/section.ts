import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import {
  APPROVAL_LIMIT_MS,
  type HostedProvider,
  hostedProviders,
  POLL_INTERVAL_MS,
} from "../../../../../../shared/web/src/hosted-approval";
import { accountList } from "../people/linked-accounts";
import { ownProfile, type Roster } from "../people/roster";
import { LocalSettingsSection, type SectionSession } from "../sign-in/session";
import { type Accounts, type Command, linkAccount, linkedAccounts, type Notice, type Outcome } from "./api";

type Review = Extract<Outcome, { kind: "review" }>;
type State = Exclude<Outcome, { kind: "wait" }> | { kind: "confirm" | "proof" | "starting" | "cancelling" };

const problems: Record<Notice, string> = {
  cancelled: "Request cancelled.",
  busy: "Too many requests. Wait a minute before starting again.",
  unavailable: "Could not confirm the link. Check Your sign-in before trying again. Your passkeys still work.",
  ended: "This request expired. Start again to get a new code.",
  local_proof: "Use a passkey for this profile to confirm it’s you.",
  refused: "This request wasn’t approved. Start a new request in this tab.",
  link_conflict: "That account can’t be linked here. Try a different account or ask a workshop Admin for help.",
};

export class SettingsLinkAccount extends LocalSettingsSection {
  static override properties = { ...LocalSettingsSection.properties, provider: { attribute: false } };
  declare provider: HostedProvider;
  private readonly accounts = new ResourceController<Accounts | null>(this);
  private readonly profile = new ResourceController<Roster>(this);
  private lease: SectionSession | undefined;
  private state: State = { kind: "confirm" };
  private action = new AbortController();
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("pagehide", this.leave);
  }

  private leave = () => {
    this.stop();
    this.show({ kind: "confirm" });
  };

  protected override willUpdate(changed: Map<PropertyKey, unknown>) {
    const lease = this.settings?.visible ? this.sectionSession() : undefined;
    if (lease?.session === this.lease?.session && !changed.has("provider")) return;
    this.stop();
    this.lease = lease;
    this.state = { kind: "confirm" };
    const runtime = lease?.session.remembered ? lease.runtime : undefined;
    this.accounts.use(runtime, runtime && linkedAccounts);
    this.profile.use(runtime, runtime && ownProfile);
  }

  override disconnectedCallback() {
    window.removeEventListener("pagehide", this.leave);
    this.stop();
    this.state = { kind: "confirm" };
    this.lease = undefined;
    super.disconnectedCallback();
  }

  private stop() {
    this.action.abort();
    clearTimeout(this.expiry);
    clearTimeout(this.timer);
  }

  private show(state: State) {
    this.state = state;
    this.requestUpdate();
    void this.updateComplete.then(() => {
      if (this.state === state) this.querySelector<HTMLElement>("[data-link-focus]")?.focus();
    });
  }

  private begin = () => {
    const value = this.accounts.value;
    if (value?.status !== "ready" || !value.data || this.state.kind !== "confirm") return;
    if (value.data.fresh) this.start(false);
    else this.show({ kind: "proof" });
  };

  private start(prompt: boolean) {
    if (this.state.kind === "starting") return;
    this.stop();
    this.action = new AbortController();
    this.show({ kind: "starting" });
    void this.run({ kind: "start", provider: this.provider, prompt });
  }

  private async run(command: Command) {
    const { lease, action } = this;
    if (!lease || !this.isCurrent(lease)) return;
    const result = await lease.runtime
      .mutate(linkAccount, { command, signal: action.signal })
      .catch(() => ({ kind: "notice", code: "unavailable" }) as const);
    if (action.signal.aborted || !this.isCurrent(lease)) return;
    if (result.kind === "review") this.wait(result);
    else if (result.kind === "wait") {
      if (this.state.kind === "review") this.schedule(this.state, result.delay);
    } else {
      this.stop();
      this.show(result);
    }
  }

  private wait(review: Review) {
    const remaining = Math.min(APPROVAL_LIMIT_MS, review.approval.expiresAtMs - Date.now());
    if (remaining <= 0) return this.expire();
    this.show(review);
    this.expiry = setTimeout(() => this.expire(), remaining);
    this.schedule(review, POLL_INTERVAL_MS);
  }

  private expire() {
    this.stop();
    this.show({ kind: "notice", code: "ended" });
  }

  private schedule(review: Review, retry: number) {
    const delay = Math.max(POLL_INTERVAL_MS, retry);
    if (delay >= APPROVAL_LIMIT_MS) return;
    this.timer = setTimeout(() => {
      if (Date.now() >= review.approval.expiresAtMs) this.expire();
      else void this.run({ kind: "poll", proof: review.proof });
    }, delay);
  }

  private cancel = () => {
    const previous = this.state;
    this.stop();
    if (previous.kind !== "review") {
      this.settings?.navigate("/settings?view=your-sign-in");
      return;
    }
    this.action = new AbortController();
    this.show({ kind: "cancelling" });
    void this.run({ kind: "cancel", proof: previous.proof });
  };

  private get name() {
    return hostedProviders[this.provider];
  }

  private question() {
    const profile = this.profile.value;
    const links = this.accounts.value;
    if (profile?.status === "failed" || links?.status === "failed") {
      return html`<p role="alert" data-code="unread">Could not check your sign-in methods. Reload to try again.</p>`;
    }
    if (profile?.status !== "ready" || links?.status !== "ready")
      return html`<p role="status">Checking your sign-in…</p>`;
    if (!links.data || links.data.links.some((item) => item.provider === this.provider)) {
      return html`<p role="alert" data-code="not_available">This sign-in option is no longer available to link.</p>`;
    }
    if (!profile.data.people[0]?.passkeys.length) {
      return html`<p role="alert" data-code="no_passkey">Add a local passkey before linking an online account.</p>`;
    }
    return html`<h2 class="settings-page-card-title">Link ${this.name}?</h2>
      <p>You’ll sign in with ${this.name} once to link it to this profile. Linking doesn’t change your role or
        what you can do here, and your passkeys keep working.</p>
      <p class="hint">A linked account only signs you in. Sensitive changes are still confirmed with a passkey.</p>
      <div class="actions">
        <button data-action="secondary" type="button" @click=${this.cancel}>Cancel</button>
        <button data-action="primary" type="button" @click=${this.begin}>Continue with ${this.name}</button>
      </div>`;
  }

  private proof() {
    return html`<h2 class="settings-page-card-title">Confirm it’s you first</h2>
      <p>Use your passkey now, then sign in with ${this.name} in a new tab.</p>
      <div class="actions">
        <button data-action="secondary" type="button" @click=${this.cancel}>Cancel</button>
        <button data-action="primary" type="button" data-link-focus @click=${() => this.start(true)}>Use a passkey</button>
      </div>`;
  }

  private review({ approval }: Review) {
    return html`<h2 class="settings-page-card-title">Finish in the new tab</h2>
      <p>Keep this tab open. Check the workshop address, account and link request in Prism3D Identity
        before entering the code.</p>
      <p role="status">Comparison code: <strong>${approval.comparisonCode}</strong> · Expires
        <time datetime=${new Date(approval.expiresAtMs).toISOString()}>${new Date(approval.expiresAtMs).toLocaleTimeString()}</time></p>
      <div class="actions">
        <button type="button" data-action="secondary" @click=${this.cancel}>Cancel request</button>
        <a class="external-link" data-link-focus href=${approval.reviewUrl} target="_blank" rel="noopener noreferrer">
          Open review in a new tab</a>
      </div>`;
  }

  private content() {
    const { state } = this;
    switch (state.kind) {
      case "confirm":
        return this.question();
      case "proof":
        return this.proof();
      case "starting":
        return html`<p role="status">Starting online approval…</p><button type="button" data-action="secondary"
          @click=${this.cancel}>Cancel</button>`;
      case "review":
        return this.review(state);
      case "cancelling":
        return html`<p role="status">Cancelling request…</p>`;
      case "linked":
        return html`<p data-link-focus tabindex="-1" role="status" data-code="linked">Online sign-in linked.</p>
          ${accountList(this.accounts.value)}`;
      case "notice":
        return html`<p data-link-focus tabindex="-1" role=${state.code === "cancelled" ? "status" : "alert"}
          data-code=${state.code}>${problems[state.code]}</p>
          ${
            state.code === "local_proof"
              ? this.proof()
              : html`<div><button type="button" data-action="primary"
            @click=${() => this.show({ kind: "confirm" })}>Try again</button></div>`
          }`;
      default:
        return state satisfies never;
    }
  }

  protected override render() {
    if (!this.lease) return nothing;
    return html`<section id="link-${this.provider}" tabindex="-1" aria-label="Link ${this.name}"
      class="settings-page-card settings-page-link-account">
      ${
        this.lease.session.remembered
          ? this.content()
          : html`<p role="alert" data-code="shared">
        Sign in on a remembered browser to link an account.</p>`
      }
    </section>`;
  }
}

customElements.define("settings-link-account", SettingsLinkAccount);
