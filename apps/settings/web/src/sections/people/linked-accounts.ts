import { type ReadValue, type Resource, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import {
  host,
  json,
  LocalSettingsSection,
  listOf,
  record,
  type SectionSession,
  SettingsReadError,
  text,
} from "../sign-in/session";

type Provider = "google" | "github";

interface LinkedAccount {
  readonly id: string;
  readonly provider: Provider | null;
}

function isLink(value: unknown): value is LinkedAccount {
  if (!record(value) || !text(value["id"])) return false;
  const provider = value["provider"];
  return provider === null || provider === "google" || provider === "github";
}

const linkedAccounts: Resource<readonly LinkedAccount[] | null> = {
  owner: host,
  key: ["hosted-links"],
  async read({ request }) {
    const response = await request("session/hosted-links");
    if (response.status === 404) return null;
    if (!response.ok) throw new SettingsReadError(response.status);
    const body = await json(response);
    if (!record(body) || !listOf(body["links"], isLink)) throw new Error("Invalid hosted links");
    return body["links"];
  },
};

const providerNames = { google: "Google", github: "GitHub" } satisfies Record<Provider, string>;

function accountRow({ provider }: LinkedAccount) {
  const name = provider ? providerNames[provider] : "Online sign-in";
  const detail = provider
    ? "Available for sign-in at this Workshop."
    : "The provider will appear after your next online sign-in with this account.";
  return html`<li class="settings-page-linked-account-row" aria-label=${name}>
    <p class="settings-page-linked-account-name">${name}</p>
    <p class="settings-page-linked-account-detail">${detail}</p>
  </li>`;
}

function accountList(value: ReadValue<readonly LinkedAccount[] | null> | undefined) {
  if (value?.status === "failed") {
    const error = value.error;
    if (error instanceof SettingsReadError && (error.status === 401 || error.status === 403)) return nothing;
    return html`<p class="banner settings-page-linked-accounts" role="alert" data-code="linked_accounts_unread">
      Your linked sign-in accounts could not be read.
    </p>`;
  }
  if (value?.status !== "ready" || !value.data) return nothing;
  return html`<section class="settings-page-linked-accounts" aria-labelledby="settings-linked-accounts-title">
    <h3 class="settings-page-linked-accounts-heading" id="settings-linked-accounts-title">Linked accounts</h3>
    ${
      value.data.length
        ? html`<ul class="settings-page-linked-accounts-list" aria-labelledby="settings-linked-accounts-title">
        ${repeat(value.data, ({ id }) => id, accountRow)}
      </ul>`
        : html`<p>No online sign-in accounts are linked to your profile.</p>`
    }
  </section>`;
}

class SettingsLinkedAccounts extends LocalSettingsSection {
  private readonly accounts = new ResourceController<readonly LinkedAccount[] | null>(this);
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
    return this.lease ? accountList(this.accounts.value) : nothing;
  }
}

customElements.define("settings-linked-accounts", SettingsLinkedAccounts);
