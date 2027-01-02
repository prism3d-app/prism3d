import { filamentBrand, workshopBrand, workspaceBrand } from "../../shared/web/src/product-brand.ts";
import { guides } from "./install.ts";
import type { ProductScreenName } from "./product-screens.ts";

// The static build opts in at launch. Never infer availability from a release tag or the date.
export const beta = process.env["PRISM3D_SITE_STAGE"] === "beta";

interface Job {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly screen?: ProductScreenName;
  readonly help?: { readonly id: string; readonly label: string };
  readonly status?: "coming-soon" | "not-packaged";
}

// These are things to do in the full Workshop, not standalone packages.
export const jobs: readonly Job[] = [
  {
    id: "print",
    title: "Monitor prints",
    description: "Watch print progress, temperatures and camera feeds on supported printers.",
    help: { id: "printers.monitor", label: "Follow a print" },
    screen: "detail",
  },
  {
    id: "manage",
    title: "Manage spools",
    description: "Track spool weights, labels, storage and drying.",
    help: { id: "filament.find-spool", label: "Find a spool" },
    screen: "spools",
  },
  {
    id: "model",
    title: "Design in CAD",
    description: "Sketch with constraints and create or cut solid shapes in your browser. Export STEP, STL or 3MF.",
    help: { id: "cad.start-design", label: "Start a CAD design" },
    screen: "cad",
  },
  {
    id: "slice",
    title: "Prepare print plates",
    description:
      "Orient and arrange parts, check fit and preview supported G-code. Slicing needs a configured server engine.",
    help: { id: "slicer.open-model", label: "Open a model in Slicer" },
    screen: "slicer",
  },
  {
    id: "library",
    title: "Organize projects in Library",
    description: "Keep design files and their revisions together in a shared Library.",
    help: { id: "projects.find-project", label: "Explore the Library" },
  },
  {
    id: "automations",
    title: "Automate the workshop",
    description: "Upcoming in packages. Notifications only: for example, tell you when a drying session finishes.",
    status: "not-packaged",
  },
  {
    id: "marketplace",
    title: "Marketplace",
    description: "Share designs and print profiles through Discover.",
    status: "coming-soon",
  },
];

export const apps = [
  {
    id: "prism3d",
    title: workshopBrand,
    description:
      "Monitor printers, manage stock and work on designs in one installation, with one sign-in and a shared Library.",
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
    id: "filament",
    title: filamentBrand,
    description:
      "Run your filament inventory on its own: track spools, print labels, find storage locations and record drying sessions.",
    available: beta,
  },
  {
    id: "projects",
    title: workspaceBrand,
    description:
      "Keep revisions in Library, edit a design in CAD, and prepare plates in Slicer. These tools are in the full Workshop when Library is enabled. There’s no published standalone Workspace package yet.",
    available: false,
  },
] as const;

export type ProductId = (typeof apps)[number]["id"];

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
