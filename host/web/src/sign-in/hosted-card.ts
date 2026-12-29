import { html, nothing } from "lit";
import { problem } from "./card";
import type { HostedSignIn } from "./hosted";
import { type HostedProvider, hostedProviders } from "./hosted-api";

export function hostedProvider(button: EventTarget | null): HostedProvider | null {
  if (!(button instanceof HTMLButtonElement) || button.name !== "hosted-provider") return null;
  return button.value === "google" || button.value === "github" ? button.value : null;
}

export function isWorkshopSignup(provider: HostedProvider | null, button: HTMLElement | null) {
  return provider !== null || button?.hasAttribute("data-passkey");
}

export function rememberInput(card: HTMLElement) {
  return card.querySelector<HTMLInputElement>("input[name='remember']");
}

export function clearSignInFields(card: HTMLElement) {
  for (const input of card.querySelectorAll<HTMLInputElement>("input[name='code'], input[name='name']")) {
    input.value = "";
  }
  const remember = rememberInput(card);
  if (remember) remember.checked = false;
}

export function rememberBrowser(disabled: boolean) {
  return html`
    <label class="checkbox">
      <input type="checkbox" name="remember" autocomplete="off" aria-describedby="remember-browser-hint" ?disabled=${disabled} />
      Remember this browser for 14 days
    </label>
    <p id="remember-browser-hint">Leave off on a shared computer.</p>
  `;
}

export function hostedMethods(verb: "Continue" | "Set up" | "Join", disabled: boolean, start?: (event: Event) => void) {
  return (["google", "github"] satisfies HostedProvider[]).map(
    (provider) => html`
      <button
        class="continue"
        type=${start ? "button" : "submit"}
        name="hosted-provider"
        value=${provider}
        ?disabled=${disabled}
        @click=${start ?? nothing}
      >${verb} with ${hostedProviders[provider]}</button>
    `,
  );
}

const notices = {
  cancelled: "Online sign-in cancelled.",
  ended: "This online sign-in ended. Start again or use a passkey.",
  refused: "Online sign-in was not approved. Start again or use a passkey.",
  unavailable: "Online sign-in is unavailable. Try again or use a passkey.",
  "rate-limited": "Too many online sign-in attempts. Wait and try again, or use a passkey.",
};

export function hostedStatus(hosted: HostedSignIn) {
  const state = hosted.view;
  const cancel = html`<button type="button" class="continue" @click=${() => void hosted.cancel()}>Cancel online sign-in</button>`;
  switch (state.kind) {
    case "idle":
    case "redirecting":
      return nothing;
    case "starting":
      return html`<p role="status">Starting online sign-in…</p>${cancel}`;
    case "review":
      return html`
        <p id="hosted-review-code" role="status">
          Comparison code: <strong>${state.approval.comparisonCode}</strong>.
          Check the workshop address and action in the review before entering this code. Keep this tab open while waiting for approval.
        </p>
        ${state.throttled ? html`<p role="status">Waiting to check approval again…</p>` : nothing}
        <div class="continues">
          <a class="continue" data-hosted-focus href=${state.approval.reviewUrl} aria-describedby="hosted-review-code"
            target="_blank" rel="noopener noreferrer">Open review in a new tab</a>
          ${cancel}
        </div>
      `;
    case "passkey":
      return html`
        <p role="status">Online approval received. Add a passkey here to finish.</p>
        ${problem(state.error)}
        <div class="continues">
          <button type="button" class="continue primary" data-hosted-focus @click=${() => void hosted.addPasskey()}>Add a passkey</button>
          ${cancel}
        </div>
      `;
    case "registering":
      return html`<p role="status">Adding your passkey…</p>${cancel}`;
    case "cancelling":
      return html`<p role="status">Cancelling online sign-in…</p>`;
    case "notice":
      return state.notice === "cancelled"
        ? html`<p role="status">${notices.cancelled}</p>`
        : html`<p class="banner" role="alert" data-error=${`hosted-${state.notice}`}>${notices[state.notice]}</p>`;
    default:
      return state satisfies never;
  }
}
