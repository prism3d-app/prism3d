import { type Resource, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { learnMore } from "../../../../../../shared/web/src/help/controls";
import { settingsHelp } from "../../../manifest.json";
import {
  host,
  json,
  LocalSettingsSection,
  listOf,
  record,
  type SectionSession,
  SettingsReadError,
  signIn,
  text,
} from "./session";

interface Provider {
  readonly id: string;
  readonly name: string;
  readonly protocol: string;
}

function provider(value: unknown): value is Provider {
  return record(value) && text(value["id"]) && text(value["name"]) && text(value["protocol"]);
}

const providers: Resource<readonly Provider[]> = {
  owner: host,
  key: ["identity-providers"],
  async read({ request }) {
    const response = await request("identity-providers");
    if (!response.ok) throw new SettingsReadError(response.status);
    const data = await json(response);
    if (!listOf(data, provider)) throw new Error("Invalid identity providers");
    return data;
  },
};

export class SettingsSignIn extends LocalSettingsSection {
  private readonly providers = new ResourceController<readonly Provider[]>(this);
  private lease: SectionSession | undefined;

  protected override willUpdate() {
    const lease = this.sectionSession(true);
    if (lease?.session === this.lease?.session) return;
    this.lease = lease;
    this.providers.use(lease?.runtime, lease ? providers : undefined);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.lease = undefined;
    this.providers.use(undefined, undefined);
  }

  protected override updated() {
    if (this.settings && this.lease && this.refused === 401) signIn(this.ownerDocument, this.settings);
  }

  private get refused() {
    const value = this.providers.value;
    if (value?.status === "failed" && value.error instanceof SettingsReadError) return value.error.status;
    return undefined;
  }

  protected override render() {
    if (!this.lease || this.refused === 401 || this.refused === 403) return nothing;
    const value = this.providers.value;
    const data = value?.status === "ready" || value?.status === "failed" ? value.data : undefined;
    return html`
      <section class="settings-page-card" id="sign-in" tabindex="-1" aria-label="Sign-in">
        <header class="section-head settings-page-card-head">
          <div class="settings-page-heading-row"><h2 class="settings-page-card-title">Sign-in</h2><span class="settings-page-scope">Workshop</span></div>
          <p>Everyone signs in with a passkey or a configured provider.</p>
          ${learnMore(settingsHelp["sign-in"])}
        </header>
        ${
          value?.status === "failed"
            ? html`<p role="alert" class="banner" data-code="unread">The sign-in providers could not be read.
              ${data ? "The list below may be out of date." : ""}</p>`
            : nothing
        }
        <div class="providers settings-page-sign-in-rows">
          ${data?.map(
            ({
              name,
              protocol,
            }) => html`<article class="provider settings-page-sign-in-row settings-page-sign-in-divider" aria-label=${name}>
              <div><p class="provider-name">${name}</p><p>${protocol === "oidc" ? "OIDC" : "OAuth"} · from the deployment's configuration</p></div>
            </article>`,
          )}
          ${this.guide("help.https-address", "Set up HTTPS")}
        </div>
      </section>`;
  }
}

customElements.define("settings-sign-in", SettingsSignIn);
