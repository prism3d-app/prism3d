import { html, nothing, svg } from "lit";
import type { BrowserPairing } from "./pairing";
import type { PairingProblem, PairingRequest, QR } from "./pairing-api";
import "./pairing.css";

const problems: Record<PairingProblem, string> = {
  unavailable: "The workshop could not confirm the request. Return to sign-in or start a new request.",
  ended: "This request is no longer available. It may have expired or the other browser may have signed out.",
  expired: "This matching code expired. Return to sign-in and start a new request.",
  "approval-ended": "The approval is no longer available. The other browser may have signed out. Start a new request.",
  "rate-limit": "Too many attempts. Wait before starting another request or sign in with your passkey.",
  "wrong-workshop":
    "The request could not be verified at this workshop address. Check that both browsers opened the same workshop.",
  "signed-in": "This browser is already signed in. Its current session was not replaced.",
  held: "This browser already has a passkey for this profile. Return to sign-in and use that passkey instead.",
  prompt: "No passkey was created. Try again, or cancel and sign in another way.",
  denied: "The other browser denied the request.",
};

function problem(code: PairingProblem) {
  return html`<p class="banner" role="alert" data-error=${code}>${problems[code]}</p>`;
}

function heading(text: string) {
  return html`<p class="brand-name">Another browser</p><h1 tabindex="-1" data-pairing-focus>${text}</h1>`;
}

function qrLink(code: QR | null) {
  if (!code) return nothing;
  return html`<a class="pairing-qr" href=${code.url} aria-label="Open the approval page on another browser"
    target="_blank" rel="noopener noreferrer">${svg`<svg viewBox=${`0 0 ${code.size} ${code.size}`}
      aria-hidden="true" shape-rendering="crispEdges"><path d=${code.path} /></svg>`}</a>`;
}

function timeLeft(deadline: number) {
  const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  return html`<time>${[Math.floor(seconds / 60), seconds % 60]
    .map((part) => String(part).padStart(2, "0"))
    .join(":")}</time> left.`;
}

function proof(request: PairingRequest) {
  return html`
    <div class="pairing-code-row">
      ${qrLink(request.qr)}
      <div class="pairing-details">
        <span>Matching code</span>
        <output aria-label="Matching code" aria-live="off" data-pairing-code>${request.code}</output>
      </div>
    </div>
    <div class="pairing-details">
      <strong>Check it matches on both browsers</strong>
      <p>Workshop: ${request.origin}</p>
      <p>Action: ${request.proof.purpose === "session" ? "Sign in on this browser this time only" : "Add a passkey to the same profile"}</p>
    </div>
    <p>${timeLeft(request.deadline)} Scanning or typing only opens the request. The other browser still has to approve it.
      Keep this tab open.</p>
  `;
}

export function pairingTrigger(pairing: BrowserPairing, busy: boolean) {
  return html`<button type="button" class="continue" data-pairing-trigger ?disabled=${busy} @click=${pairing.open}>
    Approve from another browser
  </button>`;
}

export function pairingCard(pairing: BrowserPairing, next: string, enroll: boolean) {
  const { view } = pairing;
  const back = html`<button type="button" class="continue" @click=${pairing.reset}>Back to sign-in</button>`;
  switch (view.kind) {
    case "closed":
      return null;
    case "choose":
      return html`
        ${heading("Approve from another browser")}
        <p>Use a personal browser already signed in to this workshop to approve access with your passkey.</p>
        <p>A one-time sign-in does not remember this browser. Add a passkey only on a personal browser you trust.</p>
        <button type="button" class="continue primary" @click=${() => void pairing.start("session", next)}>
          Sign in this time only
        </button>
        ${enroll ? html`<button type="button" class="continue" @click=${() => void pairing.start("passkey", next)}>Add a passkey</button>` : nothing}
        ${back}`;
    case "starting":
      return html`${heading("Starting the request")}<p role="status">Asking the workshop for a matching code…</p>${back}`;
    case "cancelling":
      return html`${heading("Cancelling the request")}<p role="status">Waiting for the workshop to confirm…</p>`;
    case "ended":
      return html`${heading("Request ended")}${problem(view.problem)}
        ${view.problem === "signed-in" ? html`<a class="continue primary" href=${next}>Back to workshop</a>` : nothing}
        ${back}`;
    case "pending":
      return html`
        ${heading("Approve this sign-in on your other browser")}
        <p>On your signed-in personal browser, open Settings → General → Your sign-in → Approve a browser.
          Enter the matching code there.${view.request.qr ? html`<span class="pairing-scan-hint"> You can also scan the QR code.</span>` : nothing}</p>
        ${proof(view.request)}
        <button type="button" class="continue" @click=${() => void pairing.cancel()}>Cancel request</button>`;
    case "approved":
      return html`
        ${heading("Create a passkey")}
        <p>${timeLeft(view.request.deadline)} Create a passkey to add this browser to the same profile.</p>
        ${view.problem ? problem(view.problem) : nothing}
        <button type="button" class="continue primary" @click=${() => void pairing.finish(next)}>Create a passkey</button>
        <button type="button" class="continue" @click=${() => void pairing.cancel()}>Cancel request</button>`;
    case "finishing":
      return html`${heading("Finishing sign-in")}<p role="status">Waiting for the workshop to confirm sign-in…</p>`;
  }
}
