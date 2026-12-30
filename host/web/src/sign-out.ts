import { leaveSignedOut } from "../../../shared/web/src/unsaved";

/** Start the native POST while the form is still connected. Ending the visit
 * can remove either the sidebar or the shared-session warning immediately. */
export function submitSignOut(event: SubmitEvent) {
  const form = event.currentTarget;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  form.submit();
  leaveSignedOut();
}

// A hint, never a credential or permission decision. No URL or identity
// crosses tabs. The Host still checks every page load and history restore.
const channelName = "prism3d:sign-out";
const signedOut = "signed-out";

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
  const sender = channel();
  sender?.postMessage(signedOut);
  sender?.close();
}

export function onSignOut(leave: () => void) {
  const listener = channel();
  listener?.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.data === signedOut) leave();
  });
  return () => listener?.close();
}
