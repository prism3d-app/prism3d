import { type PublishedApp, unique } from "./manifest.ts";

interface InstalledApp {
  readonly manifest: PublishedApp;
  /** Directory URL, including the ingress prefix when applicable. */
  readonly base: string;
}

export interface SharedModules {
  readonly lit: string;
  readonly runtime: string;
  readonly viewport?: { readonly script: string; readonly stylesheet: string };
}

export const viewportModule = "@prism3d/shared/viewport-view";

export function importsFor(apps: readonly InstalledApp[], shared: SharedModules) {
  const manifests = apps.map(({ manifest }) => manifest);
  const publications = manifests.flatMap(({ elements }) => elements);
  unique(
    manifests.map(({ id }) => id),
    "app ID",
  );
  unique(
    manifests.flatMap(({ routes }) => routes.map(({ path }) => path)),
    "route",
  );
  unique(
    publications.map(({ tag }) => tag),
    "element tag",
  );
  const entries = apps.flatMap(({ manifest, base }) =>
    manifest.elements.map(({ module, script }) => [module, `${base}${script}`] as const),
  );
  const viewport = shared.viewport ? [[viewportModule, shared.viewport.script] as const] : [];
  const modules = [["lit", shared.lit], ["@prism3d/shared/runtime", shared.runtime], ...viewport, ...entries] as const;
  unique(
    modules.map(([name]) => name),
    "module",
  );
  return Object.fromEntries(modules);
}
