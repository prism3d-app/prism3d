import { expect, test } from "bun:test";
import { type ReleaseApp, releaseNavigation } from "../release-manifest";

function app(id: string, sidebar: ReleaseApp["sidebar"]): ReleaseApp {
  return {
    id,
    apiBase: `/api/${id}/`,
    sidebar,
    routes: sidebar.map(({ path }) => ({ path, element: `${id}-page` })),
    settingsSections: [],
    elements: [],
  };
}

const printers = app("printers", [{ path: "/", label: "Printers" }]);
const filament = app("filament", [{ path: "/filament", label: "Filament" }]);
const projects = app("projects", [
  { group: "workspace", path: "/workspace/library", label: "Library" },
  { group: "workspace", path: "/workspace/discover", label: "Discover" },
]);
const cad = app("cad", [{ group: "workspace", path: "/workspace/cad", label: "CAD", desktopOnly: true }]);
const production = app("production", [{ path: "/production", label: "Production" }]);
const help = app("help", [{ path: "/help", label: "Help" }]);
const settings = app("settings", [{ path: "/settings", label: "Settings" }]);
const workspace = { id: "workspace" as const, label: "Workspace", items: [...projects.sidebar] };

test("the workshop keeps its primary order and includes an installed CAD destination, not a Slicer placeholder", () => {
  const apps = [printers, filament, projects, production, cad, help, settings];
  expect(releaseNavigation({ apps }, false)).toEqual({
    primary: [
      ...printers.sidebar,
      ...filament.sidebar,
      { ...workspace, items: [...projects.sidebar, ...cad.sidebar] },
      ...production.sidebar,
    ],
    help: help.sidebar[0],
    settings: settings.sidebar[0],
  });
});

test("standalone Projects has just its installed destinations, and guests of a workshop do not see Workspace", () => {
  expect(releaseNavigation({ apps: [projects, help, settings] }, false).primary).toEqual([workspace]);
  expect(releaseNavigation({ apps: [printers, projects, cad, help, settings] }, true)).toEqual({
    primary: [...printers.sidebar],
    help: help.sidebar[0],
    settings: undefined,
  });
  expect(releaseNavigation({ apps: [printers, filament, help, settings] }, false).primary).toEqual([
    ...printers.sidebar,
    ...filament.sidebar,
  ]);
});
