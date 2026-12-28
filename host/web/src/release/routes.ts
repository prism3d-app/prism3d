import { appLabel, type Destination, type PageRoute } from "../../../../shared/web/src/manifest";
import type { Access } from "../../../../shared/web/src/runtime";
import { appHref } from "../app-path";
import { ownerNeedsProfile, type ReleaseApp, type ReleaseManifest, sees } from "../release-manifest";

export interface ReleaseRoute {
  readonly owner: string;
  readonly tag: string;
  /** The sidebar destination this address belongs to. */
  readonly label: string;
  readonly destination: string | undefined;
  readonly access: Destination["access"];
}

/** An Admin page beneath a destination that everyone can open. */
const adminPage = "printers-plate-check";
/** Has its own document, without the shell. */
const overlay = "printers-overlay";

/** An address of this release, without its ingress prefix. Home Assistant has other pages at the same origin. */
export function releasePath({ origin, pathname }: URL) {
  const prefix = appHref("/").slice(0, -1);
  return origin === location.origin && pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : undefined;
}

const segments = (path: string) => path.split("/").filter(Boolean);
const beneath = (path: string, base: string) => path === base || (base !== "/" && path.startsWith(`${base}/`));

function matches(pattern: string, path: string) {
  const expected = segments(pattern);
  const actual = segments(path);
  return expected.length === actual.length && expected.every((part, at) => part.startsWith("{") || part === actual[at]);
}

function destinationOf({ sidebar }: ReleaseApp, route: PageRoute, path: string) {
  if (route.sidebarPath) return sidebar.find((item) => item.path === route.sidebarPath);
  return sidebar.length === 1 ? sidebar[0] : sidebar.find((item) => beneath(path, item.path));
}

function toRoute(app: ReleaseApp, route: PageRoute, path: string): ReleaseRoute {
  const destination = destinationOf(app, route, path) ?? app.sidebar[0];
  return {
    owner: app.id,
    tag: route.element,
    label: destination?.label ?? appLabel(app),
    destination: destination?.path,
    access: destination?.access,
  };
}

function mayOpen({ tag, access }: ReleaseRoute, role: Access["role"]) {
  return tag === adminPage ? role === "admin" : sees(access, role);
}

function published({ apps }: ReleaseManifest, path: string) {
  for (const app of apps) {
    const route = app.routes.find((entry) => matches(entry.path, path));
    if (route) return { app, route };
  }
  return undefined;
}

function declared(manifest: ReleaseManifest, path: string) {
  const found = published(manifest, path);
  return found && toRoute(found.app, found.route, path);
}

/** The canonical child destination; a page without a sidebar entry can still show its own session. */
export function destinationKey(manifest: ReleaseManifest, path: string) {
  return declared(manifest, path)?.destination ?? path;
}

/**
 * The destination that returns to an address, and the search it returns with. A form is never returned to,
 * nor is an address without a destination of its own in an app that has several.
 */
export function returnsTo(manifest: ReleaseManifest, path: string, search: string) {
  const found = published(manifest, path);
  if (!found || found.route.returns === false) return undefined;
  const destination = destinationOf(found.app, found.route, path);
  return destination && { path: destination.path, search: without(search, found.route.returnsWithout ?? []) };
}

function without(search: string, names: readonly string[]) {
  const query = new URLSearchParams(search);
  if (!names.some((name) => query.has(name))) return search;
  for (const name of names) query.delete(name);
  return query.size ? `?${query}` : "";
}

function find(manifest: ReleaseManifest, path: string) {
  const exact = declared(manifest, path);
  if (exact) return exact;
  const { apps } = manifest;
  // An app explains an unknown address beneath its own destination.
  for (const app of apps) {
    const home = app.sidebar.find((item) => beneath(path, item.path))?.path;
    const route = app.routes.find((entry) => entry.path === home);
    if (route) return toRoute(app, route, path);
    // An app's entry can sit above its first section, as /filament does.
    const entry = app.routes.find(
      ({ path: start, sidebarPath }) => sidebarPath && beneath(sidebarPath, start) && beneath(path, start),
    );
    if (entry) return toRoute(app, entry, path);
  }
  return undefined;
}

/** Match an address, without its ingress prefix, against the installed apps' declared routes. */
export function releaseRoute(manifest: ReleaseManifest, path: string, access: Access): ReleaseRoute | undefined {
  const route = find(manifest, path);
  return route && !mayOpen(route, access.role) ? find(manifest, "/") : route;
}

/** Whether a link can open here. The server decides every other address, such as one that needs sign-in. */
export function opensHere(manifest: ReleaseManifest, path: string, access: Access) {
  const route = declared(manifest, path);
  if (!route || route.tag === overlay || !mayOpen(route, access.role)) return false;
  return access.role !== "guest" || !ownerNeedsProfile(route.owner);
}

/** Private pages need a signed-in profile even in a workshop that lets guests look around. */
export function requiresProfile(manifest: ReleaseManifest, path: string) {
  const route = find(manifest, path);
  return route !== undefined && (route.access !== undefined || ownerNeedsProfile(route.owner));
}
