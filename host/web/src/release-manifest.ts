import type { ElementPublication } from "../../../shared/web/src/element-loader.ts";
import type { Destination, PageRoute } from "../../../shared/web/src/manifest.ts";
import type { Access, InstalledApp } from "../../../shared/web/src/runtime";

export interface ReleaseApp extends InstalledApp {
  readonly label?: string;
  readonly routes: readonly PageRoute[];
  readonly sidebar: readonly Destination[];
  readonly elements: readonly ElementPublication[];
  readonly settingsSections: readonly string[];
}

export interface ReleaseManifest {
  readonly apps: readonly ReleaseApp[];
  readonly hostElements?: readonly ElementPublication[];
}

export const releaseManifestId = "prism3d-release";
const privateOwners = new Set(["settings", "automations", "production", "projects", "cad", "slicer"]);

export function ownerNeedsProfile(owner: string) {
  return privateOwners.has(owner);
}

/** The local build owns this data; no reachability probe can change installed apps. */
export function readReleaseManifest(document: Document): ReleaseManifest {
  const json = document.getElementById(releaseManifestId)?.textContent;
  return json ? (JSON.parse(json) as ReleaseManifest) : { apps: [] };
}

export function publishedElement({ apps, hostElements }: ReleaseManifest, owner: string, tag: string) {
  const elements = owner === "host" ? hostElements : apps.find(({ id }) => id === owner)?.elements;
  return elements?.find((element) => element.tag === tag);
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
  for (const { items } of groups.values()) items.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  return primary;
}

/** Whether a role sees a destination. The server still decides what each address returns. */
export function sees(access: Destination["access"], role: Access["role"]) {
  if (access === undefined) return true;
  return role === "admin" || role === access;
}

/** Apps whose destination has its own place in the panel instead of the list of sections. */
const placed = new Set(["automations", "settings", "help"]);

export function releaseNavigation({ apps }: ReleaseManifest, role: Access["role"]) {
  const guest = role === "guest";
  const primary = apps.filter(({ id }) => !placed.has(id) && !(guest && ownerNeedsProfile(id)));
  const automations = apps.find(({ id }) => id === "automations")?.sidebar[0];
  return {
    primary: groupDestinations(primary.flatMap(({ sidebar }) => sidebar).filter(({ access }) => sees(access, role))),
    help: apps.find(({ id }) => id === "help")?.sidebar[0],
    automations: automations && sees(automations.access, role) ? automations : undefined,
    settings: guest ? undefined : apps.find(({ id }) => id === "settings")?.sidebar[0],
  };
}
