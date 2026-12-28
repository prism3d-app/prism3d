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
const automations = app("automations", [{ path: "/automations", label: "Automations", access: "admin" }]);
const help = app("help", [{ path: "/help", label: "Help" }]);
const settings = app("settings", [{ path: "/settings", label: "Settings" }]);
const workspace = { id: "workspace" as const, label: "Workspace", items: [...projects.sidebar] };

test("the workshop keeps its primary order and includes an installed CAD destination, not a Slicer placeholder", () => {
  const apps = [printers, filament, projects, production, cad, automations, help, settings];
  expect(releaseNavigation({ apps }, "admin")).toEqual({
    primary: [
      ...printers.sidebar,
      ...filament.sidebar,
      { ...workspace, items: [...projects.sidebar, ...cad.sidebar] },
      ...production.sidebar,
    ],
    automations: automations.sidebar[0],
    help: help.sidebar[0],
    settings: settings.sidebar[0],
  });
});

test("Automations has its own place, for Admins of a release that includes it", () => {
  const shown = (apps: ReleaseApp[], role: "admin" | "member" | "guest") => releaseNavigation({ apps }, role);
  expect(shown([filament, automations], "admin").automations).toEqual(automations.sidebar[0]);
  expect(shown([filament, automations], "member").automations).toBeUndefined();
  expect(shown([filament, automations], "guest").automations).toBeUndefined();
  expect(shown([filament], "admin").automations).toBeUndefined();
  expect(shown([filament, automations], "member").primary).toEqual([...filament.sidebar]);
});

test("standalone Projects has just its installed destinations, and guests of a workshop do not see Workspace", () => {
  expect(releaseNavigation({ apps: [projects, help, settings] }, "admin").primary).toEqual([workspace]);
  expect(releaseNavigation({ apps: [printers, projects, cad, help, settings] }, "guest")).toEqual({
    primary: [...printers.sidebar],
    automations: undefined,
    help: help.sidebar[0],
    settings: undefined,
  });
  expect(releaseNavigation({ apps: [printers, filament, help, settings] }, "admin").primary).toEqual([
    ...printers.sidebar,
    ...filament.sidebar,
  ]);
});

test("a group filled by several apps follows the declared order and hides what the role may not see", () => {
  const group = "printers" as const;
  const fleet = { group, path: "/", label: "All printers" };
  const upkeep = { group, path: "/upkeep", label: "Upkeep", access: "member", order: 2 } as const;
  const clips = { group, path: "/clips", label: "Clips", access: "admin", order: 3 } as const;
  const queue = { group, path: "/queue", label: "Queue", order: 1 } as const;
  const apps = [app("printers", [fleet, upkeep, clips]), filament, app("production", [queue])];
  const shown = (role: "admin" | "member" | "guest") => releaseNavigation({ apps }, role).primary[0];
  const printing = { id: group, label: "Printers" };
  expect(shown("admin")).toEqual({ ...printing, items: [fleet, queue, upkeep, clips] });
  expect(shown("member")).toEqual({ ...printing, items: [fleet, queue, upkeep] });
  expect(shown("guest")).toEqual({ ...printing, items: [fleet] });
});
