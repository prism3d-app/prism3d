import { helpIndexFile } from "../../shared/web/src/help/publication.ts";
import { importsFor, viewportModule } from "../../shared/web/src/import-map.ts";
import { appLabel } from "../../shared/web/src/manifest.ts";
import type { ReleaseManifest } from "./src/release-manifest.ts";

type InstalledApp = Parameters<typeof importsFor>[0][number];
type SharedModules = Parameters<typeof importsFor>[1];

function appPublication({ manifest, base }: InstalledApp): ReleaseManifest["apps"][number] {
  const { id, label, routes, sidebar, elements, settingsSections, help, settingsHelp } = manifest;
  return {
    id,
    ...(label && { label }),
    apiBase: `/api/${id}/`,
    ...(help?.length && {
      help: {
        index: `${base}${helpIndexFile}`,
        ids: help,
        ...(settingsHelp && { settingsHelp }),
        label: id === "help" ? "General" : appLabel(manifest),
      },
    }),
    routes: routes.filter((route) => "element" in route),
    sidebar,
    settingsSections,
    elements: elements.map(({ tag, module, stylesheet }) => ({ tag, module, stylesheet: `${base}${stylesheet}` })),
  };
}

export function releaseDocument(apps: readonly InstalledApp[], { lit, runtime, viewport }: SharedModules) {
  const hasEditor = apps.some(({ manifest }) => manifest.id === "cad" || manifest.id === "slicer");
  const published = hasEditor ? viewport : undefined;
  const manifest: ReleaseManifest = { apps: apps.map(appPublication) };
  if (!published) return { importMap: { imports: importsFor(apps, { lit, runtime }) }, manifest };
  return {
    importMap: { imports: importsFor(apps, { lit, runtime, viewport: published }) },
    manifest: {
      ...manifest,
      hostElements: [{ tag: "viewport-view", module: viewportModule, stylesheet: published.stylesheet }],
    },
  };
}
