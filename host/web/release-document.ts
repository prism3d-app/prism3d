import { helpIndexFile } from "../../shared/web/src/help/publication.ts";
import { importsFor } from "../../shared/web/src/import-map.ts";
import { appLabel } from "../../shared/web/src/manifest.ts";
import type { ReleaseManifest } from "./src/release-manifest.ts";

type InstalledApp = Parameters<typeof importsFor>[0][number];
type SharedModules = Parameters<typeof importsFor>[1];

export function releaseDocument(apps: readonly InstalledApp[], shared: SharedModules) {
  return {
    importMap: { imports: importsFor(apps, shared) },
    manifest: {
      apps: apps.map(({ manifest, base }) => {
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
          elements: elements.map(({ tag, module, stylesheet }) => ({
            tag,
            module,
            stylesheet: `${base}${stylesheet}`,
          })),
        };
      }),
    } satisfies ReleaseManifest,
  };
}
