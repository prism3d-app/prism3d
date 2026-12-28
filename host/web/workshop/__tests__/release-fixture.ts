import automations from "../../../../apps/automations/web/manifest.json";
import cad from "../../../../apps/cad/web/manifest.json";
import filament from "../../../../apps/filament/web/manifest.json";
import help from "../../../../apps/help/web/manifest.json";
import printers from "../../../../apps/printers/web/manifest.json";
import production from "../../../../apps/production/web/manifest.json";
import projects from "../../../../apps/projects/web/manifest.json";
import settings from "../../../../apps/settings/web/manifest.json";
import slicer from "../../../../apps/slicer/web/manifest.json";
import { moduleName, readAppManifest } from "../../../../shared/web/src/manifest";
import { type ReleaseManifest, releaseManifestId } from "../../src/release-manifest";

/** Filament's Help articles. The other apps in this assembly have none. */
export const helpIndex = "/filament/assets/apps/filament/help/index.json";
export const helpArticles = filament.help.map((id) => ({ id, title: id, text: id }));

export function releaseFixture(selection?: readonly string[]): ReleaseManifest {
  const apps = [printers, filament, projects, cad, slicer, production, automations, help, settings]
    .map(readAppManifest)
    .filter(({ id }) => !selection || selection.includes(id))
    .map(({ id, routes, sidebar, settingsSections, elements, ...app }) => ({
      id,
      ...(app.label !== undefined && { label: app.label }),
      routes: routes.filter((route) => "element" in route),
      sidebar,
      settingsSections,
      apiBase: `/api/${id}/`,
      ...(id === "filament" && { help: { index: helpIndex, label: "Filament", ids: filament.help } }),
      elements: elements.map(({ tag }) => ({ tag, module: moduleName(id, tag), stylesheet: "/lit-test.css" })),
    }));
  return { apps };
}

export function setReleaseFixture(selection?: readonly string[]) {
  const script = document.getElementById(releaseManifestId) ?? document.createElement("script");
  script.id = releaseManifestId;
  script.setAttribute("type", "application/json");
  script.textContent = JSON.stringify(releaseFixture(selection));
  if (!script.isConnected) document.head.append(script);
}
