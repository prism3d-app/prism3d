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

export const releaseManifestId = "prism3d-release";
const privateOwners = new Set(["settings", "production", "projects", "cad", "slicer"]);

export function ownerNeedsProfile(owner: string) {
  return privateOwners.has(owner);
}

/** The local build owns this data; no reachability probe can change installed apps. */
export function readReleaseManifest(document: Document): ReleaseManifest {
  const json = document.getElementById(releaseManifestId)?.textContent;
  return json ? (JSON.parse(json) as ReleaseManifest) : { apps: [] };
}

export function publishedElement({ apps }: ReleaseManifest, owner: string, tag: string) {
  return apps.find(({ id }) => id === owner)?.elements.find((element) => element.tag === tag);
}

const groupLabels = { workspace: "Workspace", printers: "Printers", filament: "Filament" };

interface DestinationGroup {
  readonly id: keyof typeof groupLabels;
  readonly label: string;
  readonly items: Destination[];
}

function groupDestinations(destinations: readonly Destination[]) {
  const primary: (Destination | DestinationGroup)[] = [];
  const groups = new Map<DestinationGroup["id"], DestinationGroup>();
  for (const item of destinations) {
    const id = item.group;
    if (id === undefined) {
      primary.push(item);
      continue;
    }
    const prior = groups.get(id);
    if (prior) prior.items.push(item);
    else {
      const group = { id, label: groupLabels[id], items: [item] };
      groups.set(id, group);
      primary.push(group);
    }
  }
  return primary;
}

export function releaseNavigation({ apps }: ReleaseManifest, guest: boolean) {
  const primary = apps.filter(({ id }) => id !== "help" && id !== "settings" && !(guest && ownerNeedsProfile(id)));
  return {
    primary: groupDestinations(primary.flatMap(({ sidebar }) => sidebar)),
    help: apps.find(({ id }) => id === "help")?.sidebar[0],
    settings: guest ? undefined : apps.find(({ id }) => id === "settings")?.sidebar[0],
  };
}
