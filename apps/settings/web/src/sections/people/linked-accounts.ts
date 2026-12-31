import { type ReadValue, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type HostedProvider, hostedProviders } from "../../../../../../shared/web/src/hosted-approval";
import {
  type Accounts,
  type DisconnectOutcome,
  disconnectAccount,
  type LinkedAccount,
  linkedAccounts,
} from "../link-account/api";
import { LocalSettingsSection, type SectionSession, SettingsReadError } from "../sign-in/session";
import { Confirmation } from "./confirmation";

const accountName = ({ provider }: LinkedAccount) => (provider ? hostedProviders[provider] : "Online sign-in");
type Disconnect = (event: Event, account: LinkedAccount) => void;

function accountRow(account: LinkedAccount, disconnect?: Disconnect) {
  const name = accountName(account);
  const detail = account.provider
    ? "Available for sign-in at this Workshop."
    : "The provider will appear after your next online sign-in with this account.";
  return html`<li class="settings-page-linked-account-row" aria-label=${name}>
    <p class="settings-page-linked-account-name">${name}</p>
    <p class="settings-page-linked-account-detail">${detail}</p>
    ${
      disconnect
        ? html`<div><button type="button" data-action="secondary"
      aria-label="Disconnect ${name}" @click=${(event: Event) => disconnect(event, account)}>Disconnect</button></div>`
        : nothing
    }
  </li>`;
}

function choice(accounts: Accounts, provider: HostedProvider) {
  if (accounts.links.some((link) => link.provider === provider)) return nothing;
  const name = hostedProviders[provider];
  return html`<a class="settings-page-linked-account-row settings-page-linked-account-choice device-choice" aria-label="Link ${name}"
      href="/settings?view=link-${provider}">
    <span class="settings-page-linked-account-name">Link ${name}</span>
    <span class="settings-page-linked-account-detail">Sign in to this workshop with ${name} as well</span>
    <span class="settings-page-linked-account-arrow device-arrow" aria-hidden="true">›</span>
  </a>`;
}

function unread(error: Error) {
  if (error instanceof SettingsReadError && (error.status === 401 || error.status === 403)) return nothing;
  return html`<p class="banner settings-page-linked-accounts" role="alert" data-code="linked_accounts_unread">
    Your linked sign-in accounts could not be read.
  </p>`;
}

function passkeyAdvice() {
  return html`<p class="hint" data-code="local_proof">To disconnect an online sign-in, sign out and sign in again
    with a local passkey on a personal browser. Select <strong>Remember this browser</strong>.
    <a class="link-chip" href="/help/help/regain-access">Regain access</a></p>`;
}

interface Actions {
  readonly disconnect?: Disconnect;
}

function accountActions(data: Accounts, actions: Actions | undefined, disconnect: Disconnect | undefined) {
  if (!actions) return nothing;
  return html`${data.links.length && !disconnect ? passkeyAdvice() : nothing}
    ${actions.disconnect ? html`${choice(data, "google")}${choice(data, "github")}` : nothing}`;
}

export function accountList(value: ReadValue<Accounts | null> | undefined, actions?: Actions) {
  if (value?.status === "failed") return unread(value.error);
  if (value?.status !== "ready" || !value.data) return nothing;
  if (value.refreshing) return html`<progress aria-label="Updating linked accounts"></progress>`;
  const { data } = value;
  const disconnect = data.fresh ? actions?.disconnect : undefined;
  return html`<section class="settings-page-linked-accounts" aria-labelledby="settings-linked-accounts-title">
    <h3 class="settings-page-linked-accounts-heading" id="settings-linked-accounts-title">Linked accounts</h3>
    ${
      data.links.length
        ? html`<ul class="settings-page-linked-accounts-list" aria-labelledby="settings-linked-accounts-title">
        ${repeat(
          data.links,
          ({ id }) => id,
          (account) => accountRow(account, disconnect),
        )}
      </ul>`
        : html`<p>No online sign-in accounts are linked to your profile.</p>`
    }
    ${accountActions(data, actions, disconnect)}
  </section>`;
}

type Review = { readonly list: Accounts; readonly account: LinkedAccount };
type State =
  { kind: "idle" } | { kind: "review" | "sending"; review: Review } | { kind: "result"; outcome: DisconnectOutcome };

function notice(outcome: DisconnectOutcome) {
  if (outcome === "disconnected")
    return html`<p class="hint" role="status" data-code=${outcome}>Online sign-in disconnected.</p>`;
  if (outcome === "local_proof")
    return html`<p class="banner" role="alert" data-code="disconnect_local_proof">
    Disconnect needs a recent local passkey sign-in. The online account was not removed.</p>`;
  return html`<p class="banner" role="alert" data-code=${outcome}>${
    outcome === "changed"
      ? "That sign-in method is no longer listed."
      : "Could not confirm disconnect. Check the updated list before trying again."
  }</p>`;
}

class SettingsLinkedAccounts extends LocalSettingsSection {
  private readonly accounts = new ResourceController<Accounts | null>(this);
  private readonly confirmation = new Confirmation(this);
  private lease: SectionSession | undefined;
  private state: State = { kind: "idle" };

  protected override willUpdate() {
    const lease = this.settings?.visible ? this.sectionSession() : undefined;
    if (lease?.session !== this.lease?.session) this.reset(lease);
    if (this.state.kind === "review" && this.state.review.list !== this.ready) this.cancel();
  }

  private reset(lease: SectionSession | undefined) {
    this.confirmation.dismiss();
    this.state = { kind: "idle" };
    this.lease = lease;
    this.accounts.use(lease?.runtime, lease ? linkedAccounts : undefined);
  }

  override disconnectedCallback() {
    this.reset(undefined);
    super.disconnectedCallback();
  }

  private get ready() {
    const value = this.accounts.value;
    return value?.status === "ready" && !value.refreshing ? value.data : undefined;
  }

  private ask: Disconnect = (event, account) => {
    const list = this.ready;
    if (!list?.fresh || !list.links.includes(account) || this.state.kind === "sending") return;
    this.confirmation.ask(event);
    this.state = { kind: "review", review: { list, account } };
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
    const outcome = await lease.runtime
      .mutate(disconnectAccount, state.review.account)
      .catch(() => "unconfirmed" as const);
    if (lease !== this.lease || !this.isCurrent(lease)) return;
    this.confirmation.dismiss();
    this.state = { kind: "result", outcome };
    this.requestUpdate();
    // The opener may have disappeared when the account list was refreshed.
    await this.updateComplete;
    if (this.isCurrent(lease)) this.querySelector<HTMLElement>("[data-disconnect-result]")?.focus();
  }

  private dialog() {
    const { state } = this;
    if (state.kind !== "review" && state.kind !== "sending") return nothing;
    const name = accountName(state.review.account);
    return this.confirmation.view(
      "people",
      {
        title: `Disconnect ${name}?`,
        detail:
          "Only browsers that used this sign-in in this Workshop will be signed out. Your passkeys and this browser stay signed in. Nothing changes at the provider.",
        action: "Disconnect",
        waiting: "Disconnecting…",
        busy: state.kind === "sending",
        notice: undefined,
        cancel: this.cancel,
        confirm: () => void this.confirm(),
      },
      true,
    );
  }

  protected override render() {
    if (!this.lease) return nothing;
    const remembered = this.lease.session.remembered === true;
    const { state } = this;
    return html`
      ${state.kind === "result" ? html`<div class="settings-page-linked-accounts" tabindex="-1" data-disconnect-result>${notice(state.outcome)}</div>` : nothing}
      ${accountList(this.accounts.value, remembered ? { disconnect: this.ask } : {})}
      ${this.dialog()}`;
  }
}

customElements.define("settings-linked-accounts", SettingsLinkedAccounts);
