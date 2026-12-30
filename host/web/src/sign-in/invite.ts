import { html, type ReactiveControllerHost, type TemplateResult } from "lit";
import { notifySignOut } from "../sign-out";
import { readChoices } from "./choices";
import type { SignInChoices } from "./flow";
import { postJson } from "./passkey";
import { type Product, products } from "./product";

const INVITE_CODE = /^(?:[A-HJKMNP-Z2-9]{4}-){2}[A-HJKMNP-Z2-9]{4}$/;

const failures = {
  invite_link: [
    "Open the original invite",
    "Use the full link the person who invited you sent, or enter the code at sign in.",
  ],
  invite_address: [
    "Check the workshop address",
    "Ask the person who invited you for the secure link to their workshop.",
  ],
  invite_check: ["We couldn’t check this invite", "To try again, open the original invite link."],
  invite_expired: [
    "This invite has ended",
    "An invite works once, for up to 7 days. Ask the person who invited you for a new one.",
  ],
  invite_unavailable: [
    "This invite is unavailable",
    "It may have been used or withdrawn. Ask the person who invited you for a new one.",
  ],
} as const;

type State =
  | { kind: "checking" }
  | { kind: "failed"; error: keyof typeof failures }
  | { kind: "signed_in"; name: string }
  | { kind: "ready"; choices: SignInChoices };

export function trustedWorkshop(address: string | undefined, here: URL | Location) {
  // Reject non-origin components before URL parsing can normalize them away.
  if (!address || !/^https?:\/\/[^/\\@?#\s]+\/?$/.test(address)) return false;
  try {
    if (new URL(address).origin !== here.origin) return false;
  } catch {
    return false;
  }
  if (here.protocol === "https:") return true;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(here.hostname);
  return here.protocol === "http:" && local;
}

function acceptsInvitations(choices: SignInChoices) {
  return (
    !choices.setup && trustedWorkshop(choices.address, location) && (choices.passkeys || choices.providers.length > 0)
  );
}

function checked(status: number, body: Record<string, unknown>, choices: SignInChoices): State {
  if (status === 403) return { kind: "failed", error: "invite_address" };
  const { code, name } = body;
  if (status === 409 && (code === "invite_expired" || code === "invite_unavailable"))
    return { kind: "failed", error: code };
  if (status === 200 && body["status"] === "ready") return { kind: "ready", choices };
  if (status === 200 && body["status"] === "signed_in" && typeof name === "string" && name.trim())
    return { kind: "signed_in", name };
  return { kind: "failed", error: "invite_check" };
}

/** A link belongs only to this visit. A history restore has no code to replay. */
export class Invite {
  #code = "";
  private state: State = { kind: "checking" };

  constructor(
    private readonly host: ReactiveControllerHost,
    private readonly signal: AbortSignal,
    private readonly product: Product,
  ) {
    const code = location.hash.slice(1);
    history.replaceState(null, "", "/login/invite");
    if (!INVITE_CODE.test(code)) {
      this.state = { kind: "failed", error: "invite_link" };
      return;
    }
    this.#code = code;
    signal.addEventListener("abort", () => {
      this.#code = "";
      this.state = { kind: "checking" };
    });
    void this.check();
  }

  get joinCode() {
    return this.state.kind === "ready" ? this.#code : null;
  }

  async check() {
    if (this.signal.aborted) return;
    this.show({ kind: "checking" });
    const choices = await readChoices(this.signal);
    if (this.signal.aborted) return;
    if (!choices) return this.show({ kind: "failed", error: "invite_check" });
    if (!acceptsInvitations(choices)) return this.show({ kind: "failed", error: "invite_address" });
    if (this.product !== "workshop") delete choices.hosted;
    const reply = await postJson("/login/invite", { code: this.#code }, this.signal);
    if (!this.signal.aborted) this.show(checked(reply.status, reply.body, choices));
  }

  private async signOut() {
    if (this.state.kind !== "signed_in") return;
    this.show({ kind: "checking" });
    // Follow the Host's /login?stay=1 redirect without navigating away from the invite.
    const response = await fetch("/logout", {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
      cache: "no-store",
      signal: this.signal,
    }).catch(() => null);
    if (this.signal.aborted) return;
    if (!response?.ok) return this.show({ kind: "failed", error: "invite_check" });
    notifySignOut();
    await this.check();
  }

  private show(state: State) {
    if (state.kind === "failed") this.#code = "";
    this.state = state;
    this.host.requestUpdate();
  }

  render(join: (choices: SignInChoices) => TemplateResult) {
    const brand = products[this.product].name;
    return html`<p class="brand-name">${brand}</p>${this.content(brand, join)}`;
  }

  private content(brand: string, join: (choices: SignInChoices) => TemplateResult) {
    const state = this.state;
    switch (state.kind) {
      case "checking":
        return html`<p role="status">Checking invite…</p>`;
      case "failed": {
        const [title, detail] = failures[state.error];
        return html`
          <h1>${title}</h1>
          <p role="alert" data-error=${state.error}>${detail}</p>
          <a class="continue primary" href="/login?stay">Go to sign in</a>
        `;
      }
      case "signed_in":
        return html`
          <h1>You’re signed in as ${state.name}</h1>
          <p>This invite makes a profile for a new person. To use it, sign out first. Your own profile stays as it is.</p>
          <div class="continues">
            <a class="continue primary" href="/">Go to the workshop</a>
            <button class="continue" type="button" @click=${() => void this.signOut()}>Sign out and use the invite</button>
          </div>
        `;
      case "ready":
        return html`
          <h1>Join this workshop</h1>
          <p>You’ve been invited to the workshop at ${location.origin}. Choose the name people here will see,
            then choose how you’ll sign in. ${brand} does not keep a password.</p>
          ${join(state.choices)}
        `;
      default:
        return state satisfies never;
    }
  }
}
