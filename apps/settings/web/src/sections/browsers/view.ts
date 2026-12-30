import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { messages } from "../people/changes";
import { until } from "../people/roster";
import type { Browser, BrowserList, Outcome, Target } from "./api";

function times(browser: Browser) {
  return html`Signed in <time datetime=${browser.created_at}>${until(browser.created_at)}</time>
    · ${browser.mode === "shared" ? "Ends by" : "Stays signed in until"}
    <time datetime=${browser.deadline}>${until(browser.deadline)}</time>`;
}

function entry(name: string, detail: TemplateResult) {
  return html`<a href="/settings?view=signed-in-browsers" class="settings-page-browser-row device-choice">
    <span>${name}</span>
    <span class="settings-page-browser-detail">${detail}</span>
    <span class="device-arrow" aria-hidden="true">›</span>
  </a>`;
}

export function overview({ current, others }: BrowserList) {
  if (current.mode === "shared") {
    return html`<div class="settings-page-browser-row">
        <span>This time only</span>
        <span class="settings-page-browser-detail">${times(current)}</span>
      </div>
      ${sharedAdvice()}`;
  }
  const count = others.length;
  return html`${entry("This browser · Remembered", times(current))}
    ${
      count
        ? entry(
            count === 1 ? "1 other browser" : `${count} other browsers`,
            html`Signed in with ${others.map(({ label }) => label).join(" · ")}`,
          )
        : nothing
    }`;
}

function sharedAdvice() {
  return html`<p class="hint">Closing the browser may not sign you out. Use Sign out in the menu when you finish.
    To manage other browsers, sign in on a personal browser you trust.</p>`;
}

export function passkeyAdvice() {
  return html`<section class="settings-page-card" aria-labelledby="settings-passkey-advice">
    <h2 id="settings-passkey-advice" class="settings-page-card-title">Signing out is not removing a passkey</h2>
    <p class="quiet">Signing a browser out ends that session only. A passkey that was used there still works
      and can sign in again.</p>
    <p class="quiet">If a device or passkey is lost, remove the passkey as well.</p>
    <a class="link-chip" href="/settings?view=your-sign-in#passkeys">Go to passkeys</a>
  </section>`;
}

function row(browser: Browser, action?: TemplateResult) {
  const mode = browser.mode === "shared" ? "This time only" : "Remembered";
  return html`<li class="settings-page-browser-row" aria-label=${action ? browser.label : "This browser"}>
    <span>${action ? html`Signed in with <bdi>${browser.label}</bdi>` : "This browser"}</span>
    <span class="settings-page-browser-detail">${mode} · ${times(browser)}</span>
    ${action ?? nothing}
  </li>`;
}

export function inventory(list: BrowserList, ask: (event: Event, target: Target) => void) {
  return html`<ul class="settings-page-browser-list" aria-label="Browsers">
    ${row(list.current)}
    ${repeat(
      list.others,
      ({ id }) => id,
      (browser) =>
        row(
          browser,
          html`<button type="button" data-action="text" class="settings-page-browser-action"
        @click=${(event: Event) => ask(event, { scope: "one", browser })}>Sign out</button>`,
        ),
    )}
  </ul>
  ${list.current.mode === "shared" ? sharedAdvice() : otherActions(list, ask)}`;
}

function otherActions(list: BrowserList, ask: (event: Event, target: Target) => void) {
  return list.others.length
    ? html`<div><button type="button" data-action="secondary" @click=${(event: Event) => ask(event, { scope: "all" })}>
        Sign out of all other browsers
      </button></div>`
    : html`<p class="quiet" data-code="no_others">No other browsers are signed in.</p>`;
}

export function question(target: Target) {
  const safety = html`<span role="note" data-consequence="keep-passkeys">This browser stays signed in.
    Your passkeys still work and can sign in again.</span>`;
  if (target.scope === "all") {
    return {
      title: "Sign out of all other browsers?",
      detail: html`This ends your session on every other browser shown here. ${safety}
        Your linked accounts and recovery code stay as they are.`,
      action: "Sign out other browsers",
    };
  }
  return {
    title: "Sign out this other browser?",
    detail: html`Signed in with <bdi>${target.browser.label}</bdi> on
      <time datetime=${target.browser.created_at}>${until(target.browser.created_at)}</time>. Only that session ends.
      ${safety} If the device is lost, remove its passkey as well.`,
    action: "Sign out that browser",
  };
}

const notices = {
  signed_out_one: "That browser was signed out.",
  signed_out_all: "The other browsers were signed out.",
  changed: "This list changed. Nothing was signed out. Review the updated list before trying again.",
  fresh_sign_in: messages.fresh_sign_in,
  unconfirmed: "Could not confirm sign-out. Check the updated list before trying again.",
};

export function notice(outcome: Exclude<Outcome, "lost">) {
  return outcome === "signed_out_one" || outcome === "signed_out_all"
    ? html`<p role="status" class="hint" data-code=${outcome}>${notices[outcome]}</p>`
    : html`<p role="alert" class="banner" data-code=${outcome}>${notices[outcome]}</p>`;
}
