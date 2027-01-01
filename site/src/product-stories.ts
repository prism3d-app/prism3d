import type { ProductId } from "./product.ts";
import type { ProductScreenName } from "./product-screens.ts";

interface Story {
  readonly name: string;
  readonly summary: string;
  readonly heading: string;
  readonly intro: string;
  readonly steps: readonly { screen: ProductScreenName; title: string; caption: string }[];
  readonly packaging: string;
  readonly notes: readonly string[];
}

export const appStories: Record<ProductId, Story> = {
  prism3d: {
    name: "Prism3D",
    summary: "The full Workshop",
    heading: "One workshop, connected",
    intro: "Printers, filament and designs in one installation, with one sign-in and one shared Library.",
    steps: [
      {
        screen: "printer-spool",
        title: "See the spool on the printer",
        caption: "See the assigned spool, how much is left and a link to its inventory record.",
      },
      {
        screen: "spools",
        title: "Find the same spool in inventory",
        caption: "Open its record to see remaining weight and where the spool belongs.",
      },
      {
        screen: "slicer",
        title: "Open a Library revision in Slicer",
        caption: "Prepare a plate from the exact revision you saved.",
      },
    ],
    packaging: "Run the full Workshop on your own hardware with Docker Compose or Kubernetes.",
    notes: [
      "With the workflow profile enabled, Print queue keeps your already-sliced uploads private.",
      "Slicing needs a configured server engine and a qualified profile. No engine is bundled.",
      "Automations are upcoming in packages and send notifications only.",
    ],
  },
  printers: {
    name: "Printers",
    summary: "No standalone package yet",
    heading: "Watch the job, maintain the machine, track the spare",
    intro: "Follow jobs and look after the machines that run them.",
    steps: [
      {
        screen: "printers",
        title: "Watch the job",
        caption: "See which printers are running and check progress, temperatures and supported cameras.",
      },
      {
        screen: "maintenance",
        title: "See what maintenance is due",
        caption: "Keep due reminders, upcoming work and completed maintenance together.",
      },
      {
        screen: "parts",
        title: "Track the right spare",
        caption: "See what fits, what’s on hand and what needs reordering.",
      },
    ],
    packaging: "Use Printers in the full Workshop. There’s no published standalone Printers package yet.",
    notes: [
      "If you select a part when logging completed work, Prism3D can deduct one unit from stock. Marking work done alone doesn’t change stock.",
      "Controls and camera availability depend on the printer and its connection.",
    ],
  },
  filament: {
    name: "Filament",
    summary: "Run on its own",
    heading: "From purchase to stock to shelf",
    intro: "Know what you bought, how much is left and where to find every roll.",
    steps: [
      {
        screen: "invoice",
        title: "Review a purchase",
        caption:
          "Add rolls from supported Bambu Lab or Prusa invoices without AI. Review the matches before receiving stock.",
      },
      {
        screen: "spools",
        title: "Check what’s in stock",
        caption: "Track each roll’s remaining weight; rolls that haven’t arrived stay on order.",
      },
      {
        screen: "places",
        title: "Find it on the shelf",
        caption: "Give spools a home on a shelf or in a cabinet and see which spots are occupied.",
      },
    ],
    packaging:
      "Filament can run on its own or as part of the full Workshop. Standalone Filament doesn’t show printer positions.",
    notes: ["Print a label for each physical spool and keep its drying history with the roll."],
  },
  projects: {
    name: "Workspace",
    summary: "No standalone package yet",
    heading: "One project, from design to prepared plate",
    intro: "Keep editable designs, their exports and prepared plates together without losing earlier saves.",
    steps: [
      {
        screen: "library",
        title: "One project, every file",
        caption: "See the editable CAD design, exported STEP and prepared 3MF alongside the revision each came from.",
      },
      {
        screen: "cad",
        title: "Model the part",
        caption: "Sketch with constraints, build solids and save another editable revision.",
      },
      {
        screen: "slicer",
        title: "Arrange the plate",
        caption: "Prepare multiple copies and check that they fit the build plate.",
      },
    ],
    packaging:
      "Workspace tools are included in Workshop when Library is enabled. There’s no published standalone Workspace package yet.",
    notes: [
      "CAD and Slicer are desktop editors. The phone site shows scaled desktop screenshots.",
      "Preparing or saving a plate doesn’t start a print.",
    ],
  },
};
