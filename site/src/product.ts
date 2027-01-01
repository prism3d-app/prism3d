import { filamentBrand, workshopBrand, workspaceBrand } from "../../shared/web/src/product-brand.ts";
import { guides } from "./install.ts";

// The static build opts in at launch. Never infer availability from a release tag or the date.
export const beta = process.env["PRISM3D_SITE_STAGE"] === "beta";

// These are capabilities of the full Workshop, not standalone packages.
export const jobs = [
  {
    id: "print",
    title: "Monitor prints",
    description:
      "Watch print progress, temperatures and camera feeds on supported printers. Set maintenance reminders and keep a record of work done.",
    help: { id: "printers.monitor", label: "Follow a print" },
    screen: "detail",
  },
  {
    id: "manage",
    title: "Manage spools and projects",
    description:
      "Track spool weights, labels, storage and drying. Keep design files and their revisions together in a shared Library.",
    help: { id: "projects.find-project", label: "Explore the Library" },
    screen: "spools",
  },
  {
    id: "slice",
    title: "Prepare print plates",
    description:
      "Orient and arrange parts, check fit against published printer dimensions, and preview supported G-code. To slice, configure a verified engine and a qualified profile on your server; no engine is bundled.",
    help: { id: "slicer.open-model", label: "Open a model in Slicer" },
    screen: "slicer",
  },
  {
    id: "model",
    title: "Design in CAD",
    description:
      "Sketch with constraints and create or cut solid shapes in your browser. Save editable revisions in Library or export STEP, STL or 3MF for other tools.",
    help: { id: "cad.start-design", label: "Start a CAD design" },
    screen: "cad",
  },
] as const;

export const apps = [
  {
    id: "filament",
    title: filamentBrand,
    description:
      "Run your filament inventory on its own: track spools, print labels, find storage locations and record drying sessions.",
    available: beta,
  },
  {
    id: "printers",
    title: "Printers by Prism3D",
    description:
      "Use the full Workshop to follow prints, view cameras and track maintenance. There’s no published standalone Printers package yet.",
    // Standalone packaging (#567) is separate from the workshop's Printers screen.
    available: false,
  },
  {
    id: "projects",
    title: workspaceBrand,
    description:
      "Keep revisions in Library, edit a design in CAD, and prepare plates in Slicer. These tools are in the full Workshop when Library is enabled. There’s no published standalone Workspace package yet.",
    available: false,
  },
  {
    id: "prism3d",
    title: workshopBrand,
    description:
      "Monitor printers, manage stock and work on designs in one installation, with one sign-in and a shared Library.",
    available: beta,
    feature: {
      id: "production",
      title: "Shared print queue",
      description:
        "With the workflow profile enabled, Print queue keeps your already-sliced uploads private. It doesn’t schedule or send jobs to printers.",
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
