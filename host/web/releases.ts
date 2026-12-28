import { readReleaseApp } from "./app-build.ts";

const applications = {
  printers: { surface: "/assets/" },
  filament: { surface: "/filament/assets/" },
  projects: { surface: "/projects/assets/" },
  // Projects serves both editors in every release that includes Workspace.
  cad: { surface: "/projects/assets/" },
  slicer: { surface: "/projects/assets/" },
  production: { surface: "/assets/" },
  help: { surface: null },
  settings: { surface: null },
} as const;

type App = keyof typeof applications;
export type AssetSurface = NonNullable<(typeof applications)[App]["surface"]>;

// Order is the approved sidebar order. These are release selections, not health checks.
const common = ["help", "settings"] as const;
const workspace = ["projects", "cad", "slicer"] as const;
export const releases = {
  workshop: ["printers", "filament", ...workspace, ...common],
  withWorkflow: ["printers", "filament", ...workspace, "production", ...common],
  withoutProjects: ["printers", "filament", ...common],
  filament: ["filament", ...common],
  projects: [...workspace, ...common],
  printersOnly: ["printers", ...common],
} as const satisfies Record<string, readonly App[]>;

export function releaseApps(installed: readonly App[], hostSurface: AssetSurface = "/assets/") {
  return installed.map((id) => {
    const surface = applications[id].surface ?? hostSurface;
    const folder = `apps/${id}/`;
    return { ...readReleaseApp(id), surface, folder, base: `${surface}${folder}` };
  });
}
