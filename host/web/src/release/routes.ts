import type { Access } from "../../../../shared/web/src/runtime";
import type { ReleaseApp, ReleaseManifest } from "../release-manifest";

export interface ReleaseRoute {
  readonly owner: string;
  readonly tag: string;
  /** The sidebar destination this address belongs to. */
  readonly label: string;
}

const adminTags = new Set(["printers-timelapses", "printers-plate-check"]);
const privateOwners = new Set(["settings", "production", "projects"]);

const segments = (path: string) => path.split("/").filter(Boolean);
const beneath = (path: string, base: string) => path === base || (base !== "/" && path.startsWith(`${base}/`));

function matches(pattern: string, path: string) {
  const expected = segments(pattern);
  const actual = segments(path);
  return expected.length === actual.length && expected.every((part, at) => part.startsWith("{") || part === actual[at]);
}

function toRoute(app: ReleaseApp, tag: string, path: string): ReleaseRoute {
  const destination = app.sidebar.find((item) => beneath(path, item.path)) ?? app.sidebar[0];
  return { owner: app.id, tag, label: destination?.label ?? app.id };
}

function find({ apps }: ReleaseManifest, path: string) {
  for (const app of apps) {
    const exact = app.routes.find((route) => matches(route.path, path));
    if (exact) return toRoute(app, exact.element, path);
  }
  // An app explains an unknown address beneath its own destination.
  for (const app of apps) {
    const home = app.sidebar.find((item) => beneath(path, item.path))?.path;
    const route = app.routes.find((entry) => entry.path === home);
    if (route) return toRoute(app, route.element, path);
  }
  return undefined;
}

/** Match an address, without its ingress prefix, against the installed apps' declared routes. */
export function releaseRoute(manifest: ReleaseManifest, path: string, access: Access): ReleaseRoute | undefined {
  const route = find(manifest, path);
  return route && adminTags.has(route.tag) && access.role !== "admin" ? find(manifest, "/") : route;
}

/** Private pages need a signed-in profile even in a workshop that lets guests look around. */
export function requiresProfile(manifest: ReleaseManifest, path: string) {
  return privateOwners.has(find(manifest, path)?.owner ?? "");
}
