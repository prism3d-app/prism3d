import { type Access, type BrowserRuntime, readAccess, type Session } from "@prism3d/shared/runtime";
import { accessEnding, leaveFor } from "../../../shared/web/src/unsaved";
import { appHref, appPath, isIngress, loginPath } from "./app-path";
import { BrowserSession, type BrowserWarning, type WarningActions } from "./release/browser-session";
import { displayProfile } from "./release/requests";
import { onSignOut } from "./sign-out";

export type FailureStatus = 401 | 403 | 503;

function currentLogin() {
  return loginPath(appPath() + location.search);
}

/** Bind requests to the verified profile before any page reader can restart. */
function setAccess(runtime: BrowserRuntime, verified: Pick<Session, "access" | "remembered"> | null) {
  displayProfile(verified?.access.profile);
  runtime.setSession(verified && { epoch: 0, ...verified });
}

/** The person is no longer admitted, so nothing they left open may keep running. */
function endAccess(runtime: BrowserRuntime) {
  runtime.openWork.end();
  setAccess(runtime, null);
}

export function trackAccess(
  runtime: BrowserRuntime,
  view: {
    show(access: Access): void;
    checking(): void;
    failed(status: FailureStatus, retry: () => void): void;
    replaced(): void;
    warning?(warning: BrowserWarning | undefined, actions: WarningActions): void;
  },
) {
  let active: AbortController | undefined;
  let last: string | undefined;
  let paused = false;
  const ingress = isIngress();
  const browser = !ingress && view.warning ? new BrowserSession(view.warning, () => failed(401)) : undefined;

  function failed(status: FailureStatus) {
    active?.abort();
    const elapsed = browser?.elapsed();
    browser?.reset();
    // A local verification outage hides the existing visit until it can be
    // rechecked; unlike a denial it does not establish a new or ended session.
    if (status !== 503) endAccess(runtime);
    else if (ingress) setAccess(runtime, null);
    if (status === 401 && !ingress) leaveFor(currentLogin() + (elapsed ? "&error=session-ended" : ""));
    view.failed(status, refresh);
  }

  function show(verified: Pick<Session, "access" | "remembered">, checkBrowser: boolean) {
    const identity = JSON.stringify(verified);
    if (last !== undefined && identity !== last) {
      browser?.reset();
      endAccess(runtime);
      view.replaced();
      location.reload();
      return;
    }
    last = identity;
    setAccess(runtime, verified);
    view.show(verified.access);
    browser?.sync(checkBrowser);
  }

  function refresh() {
    checkAccess(true);
  }

  function checkAccess(checkBrowser: boolean) {
    if (paused) return;
    active?.abort();
    const pending = new AbortController();
    active = pending;
    void readAccess(appHref("/").slice(0, -1), pending.signal).then(
      (result) => {
        if (pending.signal.aborted) return;
        if ("access" in result) show(result, checkBrowser);
        else failed(result.status);
      },
      () => {},
    );
  }

  function denied(event: Event) {
    const status = event instanceof CustomEvent ? event.detail : undefined;
    failed(status === 403 || status === 503 ? status : 401);
  }

  const refreshEvents = ["focus", "prism3d:refresh-access"];
  for (const event of refreshEvents) window.addEventListener(event, refresh);
  if (ingress) window.addEventListener("prism3d:ingress-denied", denied);
  // Signing out, or going to sign-in, does not wait for the next document.
  const left = () => {
    paused = true;
    active?.abort();
    browser?.reset();
    endAccess(runtime);
  };
  const stopListening = ingress
    ? undefined
    : onSignOut(() => {
        if (!paused) leaveFor(`${currentLogin()}&stay=1`);
      });
  window.addEventListener(accessEnding, left);
  const timer = window.setInterval(() => checkAccess(false), 30_000);
  function dispose() {
    left();
    stopListening?.();
    window.clearInterval(timer);
    for (const event of refreshEvents) window.removeEventListener(event, refresh);
    window.removeEventListener("prism3d:ingress-denied", denied);
    window.removeEventListener(accessEnding, left);
    window.removeEventListener("pagehide", close);
    window.removeEventListener("pageshow", restore);
  }
  // The history cache can miss a sign-out and even a new sign-in as the
  // same profile. Retire the visit before freezing, not after the first paint.
  function retire() {
    left();
    view.checking();
  }
  function close(event: PageTransitionEvent) {
    if (event.persisted) retire();
    else dispose();
  }
  function restore(event: PageTransitionEvent) {
    if (event.persisted && !paused) retire();
    paused = false;
    refresh();
  }
  window.addEventListener("pagehide", close);
  window.addEventListener("pageshow", restore);
  refresh();
  return { dispose };
}
