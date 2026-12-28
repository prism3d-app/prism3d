import type { ElementPublication } from "../../../shared/web/src/element-loader.ts";
import type { Destination, PageRoute } from "../../../shared/web/src/manifest.ts";
import type { InstalledApp } from "../../../shared/web/src/runtime";

export interface ReleaseApp extends InstalledApp {
  readonly label?: string;
  readonly routes: readonly PageRoute[];
  readonly sidebar: readonly Destination[];
  readonly elements: readonly ElementPublication[];
  readonly settingsSections: readonly string[];
}

export interface ReleaseManifest {
  readonly apps: readonly ReleaseApp[];
}

/** Apps for signed-in people only, even in a workshop that lets guests look around. */
export const privateApps: ReadonlySet<string> = new Set(["settings", "production", "projects", "cad"]);

export const releaseManifestId = "prism3d-release";

/** The local build owns this data; no reachability probe can change installed apps. */
export function readReleaseManifest(document: Document): ReleaseManifest {
  const json = document.getElementById(releaseManifestId)?.textContent;
  return json ? (JSON.parse(json) as ReleaseManifest) : { apps: [] };
}

export function publishedElement({ apps }: ReleaseManifest, owner: string, tag: string) {
  return apps.find(({ id }) => id === owner)?.elements.find((element) => element.tag === tag);
}

export function releaseNavigation({ apps }: ReleaseManifest, guest: boolean) {
  const primary = apps.filter(({ id }) => id !== "help" && id !== "settings" && !(guest && privateApps.has(id)));
  return {
    primary: primary.flatMap(({ sidebar }) => sidebar),
    help: apps.find(({ id }) => id === "help")?.sidebar[0],
    settings: guest ? undefined : apps.find(({ id }) => id === "settings")?.sidebar[0],
  };
}
