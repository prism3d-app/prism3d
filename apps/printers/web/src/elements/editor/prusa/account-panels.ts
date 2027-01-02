import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { loginPath } from "../../../../../../../shared/web/src/app-path";
import { banner, button, field, formOf, heading, type Problem } from "../view";
import { type Accounts, type Connection, status } from "./api";

const labels = { connected: "Connected", expired: "Sign-in expired", unavailable: "Unavailable" };

export function prusaPanel(options: {
  title: string;
  saving: boolean;
  unsaved: boolean;
  close(): void;
  error: Problem | undefined;
  content: TemplateResult | undefined;
}) {
  const { title, saving, unsaved, close, error, content } = options;
  return html`${heading(
    "Printers",
    "A live view of the machines in your workshop.",
    html`<span class="printers-editor-return">${button("‹ All printers", close, saving, "link")}</span>`,
  )}
    <section class="printers-editor-panel printers-editor-flow" ?data-unsaved=${unsaved || saving}>
      <h2 class="printers-editor-panel-title" tabindex="-1" data-pe-focus="prusa">${title}</h2>
      ${banner(error)}${content}
    </section>`;
}

export function checking(account: Connection, empty: boolean, busy: boolean, back: () => void, retry: () => void) {
  return html`
    ${busy ? html`<p class="printers-editor-hint" role="status">Checking for printers on ${account.name}…</p>` : nothing}
    ${empty ? html`<p class="printers-editor-hint" role="status" data-state="empty">No printers found on ${account.name}.</p>` : nothing}
    <div class="printers-editor-actions">${button("Back", back, busy)}
      ${!busy ? button("Retry printer check", retry, false, "primary") : nothing}
    </div>`;
}

export function chooseAccount(accounts: Accounts, choose: (account?: Connection) => void, close: () => void) {
  return html`<p class="printers-editor-hint">Choose which of your connections to look for printers on. No extra key is needed.</p>
    ${repeat(
      accounts.connections,
      ({ id }) => id,
      (account) => html`
      <button class="printers-editor-row" type="button" @click=${() => choose(account)}><span>${account.name}
        <small class="printers-editor-small">Prusa account · ${labels[account.status]}${account.status === "connected" ? "" : " · Reconnect"}</small>
      </span></button>
    `,
    )}
    <button class="printers-editor-row" type="button" @click=${() => choose()}><span>Connect another Prusa account
      <small class="printers-editor-small">Sign in on Prusa’s site and give the connection its own name</small></span></button>
    <p class="printers-editor-hint">Prism3D looks for printers on the connection you choose. None is added until you confirm.</p>
    <div class="printers-editor-actions">${button("Cancel", close)}</div>`;
}

type SignIn = {
  id: string;
  name: string;
  accounts: Accounts;
  account?: Connection | undefined;
  busy: boolean;
  setName(name: string): void;
  connect(name: string): void;
  cancel(): void;
};

export function signIn({ id, name, accounts, account, busy, setName, connect, cancel }: SignIn) {
  const trimmed = name.trim();
  const duplicate = accounts.connections.some(
    (other) => other.id !== account?.id && other.name.toLowerCase() === trimmed.toLowerCase(),
  );
  const disabled = busy || !trimmed || duplicate;
  return html`<p class="printers-editor-hint">Sign in on Prusa’s site. Prism3D then finds the printers on your account for you to review.</p>
    <div class="printers-editor-row"><span>Your connection<small class="printers-editor-small">${account?.name ?? "New Prusa account"}</small></span></div>
    <p class="printers-editor-hint">This connection is private to your profile. Nobody else in the workshop can see it or use it.
      Prism3D never asks for your password or codes. Your PrusaLink printers won’t change.</p>
    <form class="printers-editor-flow" @submit=${(event: Event) => {
      if (formOf(event) && !disabled) connect(trimmed);
    }}>
      <fieldset class="printers-editor-identity" ?disabled=${busy}>
        ${field(id, {
          label: "Connection name",
          name: "name",
          value: name,
          placeholder: "Home Prusa",
          autocomplete: "off",
          required: true,
          maxlength: 60,
          invalid: duplicate,
          input: ({ value }) => setName(value),
          hint: duplicate ? "Choose a different name. You already use this one." : undefined,
        })}
      </fieldset>
      <div class="printers-editor-actions">${button("Cancel", cancel, busy)}
        <button class="printers-editor-button" type="submit" ?disabled=${disabled}>${busy ? "Opening Prusa…" : "Sign in on Prusa’s site"}</button>
      </div>
    </form>`;
}

type Unavailable = "signed-out" | "loading" | "failed" | "disabled";

export function accountStatus(
  value: ReadValue<Accounts> | undefined,
  latest: Accounts | undefined,
  override: "signed-out" | "failed" | undefined,
  route: string,
  close: () => void,
  retry: () => void,
) {
  const unavailable = (kind: Unavailable, message?: string) => accountUnavailable(kind, route, close, retry, message);
  if (override) return unavailable(override);
  if (value?.status === "signed-out" || (value?.status === "failed" && status(value.error, 401)))
    return unavailable("signed-out");
  if (value?.status === "failed") return unavailable("failed");
  if (value?.status === "not-installed")
    return unavailable("disabled", "Prusa Connect is not available on this server.");
  if (!latest) return unavailable("loading");
  if (!latest.enabled) return unavailable("disabled", latest.unavailable);
  return undefined;
}

function accountUnavailable(kind: Unavailable, route: string, close: () => void, retry: () => void, message?: string) {
  return html`${accountMessage(kind, route, message)}
    <div class="printers-editor-actions">${button("Cancel", close)}${kind === "failed" ? button("Retry", retry) : nothing}</div>`;
}

function accountMessage(kind: Unavailable, route: string, message?: string) {
  if (kind === "signed-out") {
    return html`<p class="printers-editor-hint"><a class="link" href=${loginPath(route)}>Sign in to Prism3D</a> first. A Prusa connection belongs to one profile.</p>`;
  }
  if (kind === "loading")
    return html`<p class="printers-editor-hint" role="status">Loading your Prusa connections…</p>`;
  if (kind === "failed")
    return html`<p class="printers-editor-banner" role="alert" data-error="load_failed">Could not load your Prusa connections. Try again.</p>`;
  return html`<p class="printers-editor-hint" data-state="unavailable">${message}</p>`;
}
