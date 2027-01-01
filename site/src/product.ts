import { filamentBrand, workshopBrand, workspaceBrand } from "../../shared/web/src/product-brand.ts";
import { guides } from "./install.ts";

// The static build opts in at launch. Never infer availability from a release tag or the date.
export const beta = process.env["PRISM3D_SITE_STAGE"] === "beta";

export const jobs = [
  {
    id: "print",
    title: "Monitor prints",
    description:
      "Watch progress and temperatures for jobs you start from your printer or desktop slicer. Prism3D doesn’t send jobs to printers yet.",
    available: beta,
    screen: "detail",
  },
  {
    id: "manage",
    title: "Manage",
    description: "Filament and projects in one place, for one person or a team.",
    available: beta,
    screen: "spools",
  },
  {
    id: "slice",
    title: "Slice in the browser",
    description:
      "Edit plates and preview supported toolpaths in Slicer. To generate a sliced file, your server needs a verified slicing engine and a qualified profile; no engine is bundled. Slicing doesn’t start a print.",
    available: false,
    screen: null,
  },
  {
    id: "model",
    title: "Model in standalone Workspace",
    description:
      "In Workshop builds with CAD editing, sketch and edit designs in your browser and save revisions to Library.",
    available: false,
    screen: null,
  },
] as const;

export const apps = [
  {
    id: "filament",
    title: filamentBrand,
    description: "Spools, labels, drying and where everything is stored.",
    available: beta,
  },
  {
    id: "printers",
    title: "Printers by Prism3D",
    description:
      "Monitor printers and keep temperature history in the full Workshop. There’s no published standalone Printers package yet.",
    // Standalone packaging (#567) is separate from the workshop's Printers screen.
    available: false,
  },
  {
    id: "projects",
    title: workspaceBrand,
    description:
      "Library, CAD and Slicer are part of the full Workshop when Library is enabled. There’s no published standalone Workspace package yet.",
    available: beta && (guides?.has("projects") ?? true),
  },
  {
    id: "prism3d",
    title: workshopBrand,
    description: "The whole workshop in one app: printers, filament and projects together.",
    available: beta,
    feature: {
      id: "production",
      title: "Shared print queue",
      description:
        "Where Print queue is enabled, you can manage private print uploads. Uploading a file doesn’t queue or dispatch it.",
      available: false,
    },
  },
];

// Put the full workshop first on Install, followed by the standalone products.
export const products = ["prism3d", "filament", "projects", "printers"].map((id) => {
  const app = apps.find((item) => item.id === id);
  if (!app) throw new Error(`Missing install product: ${id}`);
  return {
    slug: id === "prism3d" ? undefined : id,
    name: app.title,
    description: app.description,
    guide: guides?.get(id),
  };
});
