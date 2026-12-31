import { html } from "lit";
import { leaveFor } from "../../../shared/web/src/unsaved";

let signingOut = false;

export function signOutError() {
  return html`<p role="alert" data-sign-out-error hidden>Could not sign out. Try again.</p>`;
}

/** End the private visit only after the Host confirms that logout succeeded. */
export async function submitSignOut(event: SubmitEvent) {
  const form = event.currentTarget;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (signingOut) return;
  const button = form.querySelector<HTMLButtonElement>("button[type=submit]");
  const error = form.querySelector<HTMLElement>("[data-sign-out-error]");
  signingOut = true;
  if (button) button.disabled = true;
  if (error) error.hidden = true;
  const reply = await fetch(form.action, {
    method: "POST",
    headers: { Accept: "application/json" },
    mode: "same-origin",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  signingOut = false;
  if (reply?.status !== 204) {
    if (error) error.hidden = false;
    if (button) button.disabled = false;
    return;
  }
  try {
    leaveFor("/login?stay=1");
  } finally {
    notifySignOut();
  }
}

// A hint, never a credential or permission decision. No URL or identity
// crosses tabs. The Host still checks every page load and history restore.
const channelName = "prism3d:sign-out";
const signedOut = "signed-out";
let receiving: BroadcastChannel | undefined;

function channel() {
  try {
    return new BroadcastChannel(channelName);
  } catch {
    // Without cross-tab messaging, focus and periodic checks still apply.
    return undefined;
  }
}

/** Wait for the Host's logout redirect, not a form submission that can
 * still fail or race a sibling tab's request with the old cookie. */
export function announceSignOut() {
  if (location.search !== "?stay=1") return;
  notifySignOut();
}

export function notifySignOut() {
  // A channel never delivers its own messages. Reuse this document's receiver
  // so the event reaches other tabs, not a later visit in this tab.
  if (receiving) {
    receiving.postMessage(signedOut);
    return;
  }
  const sender = channel();
  sender?.postMessage(signedOut);
  sender?.close();
}

export function onSignOut(leave: () => void) {
  const listener = channel();
  receiving = listener;
  listener?.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data === signedOut) leave();
  });
  return () => {
    if (receiving === listener) receiving = undefined;
    listener?.close();
  };
}
