import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import type { LitElement } from "lit";
import { appPath, isIngress, loginPath } from "./app-path";

/** Release membership is configured; a service failure does not change it. */
export function capabilities(page = document) {
  const runtime = runtimeFor(page);
  const printers = Boolean(runtime.apiBase("printers"));
  const host = Boolean(runtime.apiBase("host"));
  return {
    product: printers ? ("prism3d" as const) : ("filament" as const),
    identity: isIngress(page) ? ("home-assistant" as const) : ("local" as const),
    printers,
    climate: host,
    aiProviders: host,
    invoiceAi: host,
  };
}

export function access(page = document) {
  return runtimeFor(page).session?.access;
}

/** Bind during willUpdate, even on wizard steps that do not have an active API read. */
export function watchSession(host: LitElement) {
  const runtime = runtimeFor(host.ownerDocument);
  if (!host.hasUpdated) {
    new ResourceController<Session>(host).use(runtime, {
      owner: { id: "filament" },
      key: ["inventory-session"],
      read: async ({ session }) => session,
    });
  }
  return runtime;
}

export function signInHere(page = document) {
  return loginPath(appPath(page) + page.location.search);
}
