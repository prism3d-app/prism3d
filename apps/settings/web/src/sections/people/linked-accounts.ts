import { type ReadValue, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type HostedProvider, hostedProviders } from "../../../../../../shared/web/src/hosted-approval";
import { type Accounts, type LinkedAccount, linkedAccounts } from "../link-account/api";
import { LocalSettingsSection, type SectionSession, SettingsReadError } from "../sign-in/session";

function accountRow({ provider }: LinkedAccount) {
  const name = provider ? hostedProviders[provider] : "Online sign-in";
  const detail = provider
    ? "Available for sign-in at this Workshop."
    : "The provider will appear after your next online sign-in with this account.";
  return html`<li class="settings-page-linked-account-row" aria-label=${name}>
    <p class="settings-page-linked-account-name">${name}</p>
    <p class="settings-page-linked-account-detail">${detail}</p>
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

export function accountList(value: ReadValue<Accounts | null> | undefined, allowLink = false) {
  if (value?.status === "failed") return unread(value.error);
  if (value?.status !== "ready" || !value.data) return nothing;
  if (value.refreshing) return html`<progress aria-label="Updating linked accounts"></progress>`;
  return html`<section class="settings-page-linked-accounts" aria-labelledby="settings-linked-accounts-title">
    <h3 class="settings-page-linked-accounts-heading" id="settings-linked-accounts-title">Linked accounts</h3>
    ${
      value.data.links.length
        ? html`<ul class="settings-page-linked-accounts-list" aria-labelledby="settings-linked-accounts-title">
        ${repeat(value.data.links, ({ id }) => id, accountRow)}
      </ul>`
        : html`<p>No online sign-in accounts are linked to your profile.</p>`
    }
    ${allowLink ? html`${choice(value.data, "google")}${choice(value.data, "github")}` : nothing}
  </section>`;
}

class SettingsLinkedAccounts extends LocalSettingsSection {
  private readonly accounts = new ResourceController<Accounts | null>(this);
  private lease: SectionSession | undefined;

  protected override willUpdate() {
    const lease = this.sectionSession();
    if (lease?.session === this.lease?.session) return;
    this.lease = lease;
    this.accounts.use(lease?.runtime, lease ? linkedAccounts : undefined);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.lease = undefined;
    this.accounts.use(undefined, undefined);
  }

  protected override render() {
    return this.lease ? accountList(this.accounts.value, this.lease.session.remembered === true) : nothing;
  }
}

customElements.define("settings-linked-accounts", SettingsLinkedAccounts);
