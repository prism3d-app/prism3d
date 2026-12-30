import { html, nothing } from "lit";
import type { Problem, Review } from "./api";

const problems: Record<Problem, string> = {
  ended: "That code is no longer available. Check it or ask the other browser to start a new request.",
  "wrong-address": "Could not verify this request. Check that both browsers opened the same workshop.",
  "rate-limit": "Too many requests. Wait before trying the code again.",
  unavailable: "Could not confirm the outcome. Check the original browser before trying again.",
  "signed-out": "Sign in on a personal browser to continue.",
  "no-proof": "No passkey confirmed this request. Enter the matching code again to retry.",
};

function heading(label: string) {
  return html`<h2 id="settings-approve-browser-heading" tabindex="-1" data-review-focus
    class="settings-page-card-title">${label}</h2>`;
}

function action(review: Review) {
  return review.purpose === "session" ? "Sign in as you, this time only" : "Add a passkey to the same profile";
}

export function entry(problem: Problem | undefined, submit: (event: SubmitEvent) => void, back: () => void) {
  return html`<h2 id="settings-approve-browser-heading" class="settings-page-card-title">Approve a browser</h2>
    <p>Enter the matching code shown in the new browser. Switch back to that same tab after you approve.</p>
    <form class="settings-page-pairing-entry" @submit=${submit}>
      <label for="pairing-code">Matching code</label>
      <input id="pairing-code" name="code" required maxlength="32" autocomplete="off" spellcheck="false"
        autocapitalize="characters" data-review-focus aria-invalid=${problem ? "true" : nothing}
        aria-describedby=${problem ? "pairing-problem pairing-hint" : "pairing-hint"}>
      ${problem ? html`<p class="banner" role="alert" id="pairing-problem" data-code=${problem}>${problems[problem]}</p>` : nothing}
      <p id="pairing-hint" class="quiet">Scanning or typing opens the request. Check it on the next screen and approve with your passkey.</p>
      <div class="settings-page-pairing-actions">
        <button type="submit" data-action="primary">Continue</button>
        <button type="button" data-action="secondary" @click=${back}>Cancel</button>
      </div>
    </form>`;
}

export function decision(review: Review, decide: (kind: "approve" | "deny") => void, back: () => void) {
  const seconds = Math.max(0, Math.ceil((review.deadline - Date.now()) / 1000));
  const remaining = [Math.floor(seconds / 60), seconds % 60].map((part) => String(part).padStart(2, "0")).join(":");
  return html`${heading("Check before you approve")}
    <p>Approve only if all three match what the other browser shows.</p>
    <dl class="settings-page-pairing-review" aria-label="Browser approval details" data-purpose=${review.purpose}>
      ${field("Workshop", review.origin)}
      ${field("The other browser will", action(review))}
      ${field("Matching code", review.code)}
    </dl>
    <p class="quiet"><time>${remaining}</time> left.
      ${
        review.purpose === "session"
          ? "A shared session ends after 15 minutes without use or after 8 hours. It can’t approve another browser."
          : "The other browser still has to create its passkey."
      }</p>
    ${review.options ? nothing : html`<p role="alert" data-code="no-proof">No confirmation passkey is available. You can still deny this request.</p>`}
    <div class="settings-page-pairing-actions">
      <button type="button" data-action="primary" ?disabled=${!review.options} @click=${() => decide("approve")}>Approve with your passkey</button>
      <button type="button" data-action="secondary" @click=${() => decide("deny")}>Deny</button>
    </div>
    <button type="button" data-action="secondary" @click=${back}>Something doesn’t match</button>`;
}

function field(label: string, value: string) {
  return html`<div class="settings-page-pairing-field"><dt class="settings-page-pairing-label">${label}</dt>
    <dd class="settings-page-pairing-value">${value}</dd></div>`;
}

export function result(kind: "approved" | "denied", back: () => void) {
  return html`${heading(kind === "approved" ? "Approved" : "Denied")}
    <p>${kind === "approved" ? "Return to the original tab. Only the tab that asked can finish." : "The request no longer grants access."}</p>
    <button type="button" data-action="primary" @click=${back}>Done</button>`;
}
