import { type Access, type BrowserRuntime, readAccess } from "@prism3d/shared/runtime";
import { accessEnding, leaveFor } from "../../../shared/web/src/unsaved";
import { appHref, appPath, isIngress, loginPath } from "./app-path";
import { displayProfile } from "./release/requests";

export type FailureStatus = 401 | 403 | 503;

function currentLogin() {
  return loginPath(appPath() + location.search + location.hash);
}

/** Bind requests to the verified profile before any page reader can restart. */
function setAccess(runtime: BrowserRuntime, access: Access | null) {
  displayProfile(access && access.role !== "guest" ? access.profile : undefined);
  runtime.setSession(access && { epoch: 0, access });
}

/** The person is no longer admitted, so nothing they left open may keep running. */
function endAccess(runtime: BrowserRuntime) {
  runtime.openWork.end();
  setAccess(runtime, null);
}

export function trackAccess(
  runtime: BrowserRuntime,
  view: { show(access: Access): void; failed(status: FailureStatus, retry: () => void): void; replaced(): void },
  profileRequired: () => boolean,
) {
  let active: AbortController | undefined;
  let last: string | undefined;
  const ingress = isIngress();

  function failed(status: FailureStatus) {
    active?.abort();
    // A local verification outage hides the existing visit until it can be
    // rechecked; unlike a denial it does not establish a new or ended session.
    if (status !== 503) endAccess(runtime);
    else if (ingress) setAccess(runtime, null);
    if (status === 401 && !ingress) leaveFor(currentLogin());
    view.failed(status, refresh);
  }

  function show(access: Access) {
    const identity = JSON.stringify(access);
    if (last !== undefined && identity !== last) {
      endAccess(runtime);
      view.replaced();
      location.reload();
      return;
    }
    last = identity;
    setAccess(runtime, access);
    view.show(access);
  }

  function refresh() {
    active?.abort();
    const pending = new AbortController();
    active = pending;
    void readAccess(appHref("/").slice(0, -1), pending.signal, { requireProfile: profileRequired() }).then(
      (result) => {
        if (pending.signal.aborted) return;
        if ("access" in result) show(result.access);
        else failed(result.status);
      },
      () => {},
    );
  }

  function denied(event: Event) {
    const status = event instanceof CustomEvent ? event.detail : undefined;
    failed(status === 403 || status === 503 ? status : 401);
  }

  const refreshEvents = ["focus", "pageshow", "prism3d:refresh-access"];
  for (const event of refreshEvents) window.addEventListener(event, refresh);
  if (ingress) window.addEventListener("prism3d:ingress-denied", denied);
  // Signing out, or going to sign-in, does not wait for the next document.
  const left = () => runtime.openWork.end();
  window.addEventListener(accessEnding, left);
  const timer = window.setInterval(refresh, 30_000);
  function dispose() {
    active?.abort();
    endAccess(runtime);
    window.clearInterval(timer);
    for (const event of refreshEvents) window.removeEventListener(event, refresh);
    window.removeEventListener("prism3d:ingress-denied", denied);
    window.removeEventListener(accessEnding, left);
    window.removeEventListener("pagehide", close);
  }
  function close(event: PageTransitionEvent) {
    if (!event.persisted) dispose();
  }
  window.addEventListener("pagehide", close);
  refresh();
  return { dispose };
}
