import { afterEach, expect } from "bun:test";
import { installRuntime, type Session } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { FittedPrinter } from "../../../fleet-data/fitted-parts";
import type { Inventory, Item, ItemDetail, Movement } from "../../../fleet-data/parts-wire";
import type { PartWear } from "../individual-api";
import { element } from "../parts";

export const listUrl = "/api/printers/supplies";
export const partsUrl = "/api/printers/parts";
export const itemUrl = `${listUrl}/nozzle`;
export const unknownWear: PartWear = {
  print_ms: null,
  prints: null,
  planned_filament_mg: null,
  planned_abrasive_filament_mm: null,
};
export const modelChoices = [
  { id: "mk4s", name: "Prusa MK4S" },
  { id: "core-one", name: "CORE One" },
];
export const categoryChoices = [
  { id: "cleaning", name: "Cleaning" },
  { id: "cables_and_fasteners", name: "Cables and fasteners" },
];
export const nozzle: Item = {
  id: "nozzle",
  revision: 7,
  on_hand: 3,
  name: "Nextruder nozzle",
  category: null,
  unit: null,
  part_number: null,
  location: "Bin 4",
  seller: null,
  reorder_level: 3,
  compatibility: { kind: "models", models: ["mk4s", "core-one"] },
  last_paid: null,
};
export const opening: Movement = {
  id: "opening",
  kind: "opening",
  previous_count: 0,
  on_hand: 3,
  author_id: "opaque-profile-2",
  logged_at: "2025-10-14T10:00:00Z",
  note: null,
};
export const user: Session = {
  epoch: 1,
  access: { profile: "opaque-profile-1", role: "user", version: 1, printer_ids: [] },
};
export const admin: Session = {
  epoch: 1,
  access: { profile: "opaque-profile-1", role: "admin", version: 1 },
};

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

type Fetch = (url: string, init: RequestInit) => Response | Promise<Response>;

export function mount(fetch: Fetch, session = user) {
  const app = mountParts((url, init) => (url === partsUrl ? Response.json([]) : fetch(url, init)), session);
  void app.node.updateComplete.then(() => fireEvent.click(app.screen.getByRole("button", { name: "Supplies" })));
  return app;
}

export function mountParts(fetch: Fetch, session = user, fittedPrinter?: FittedPrinter) {
  const frame = document.createElement("iframe");
  const settings = Reflect.get(window, "happyDOM").settings;
  const existing = settings.enableIframePageLoading;
  settings.enableIframePageLoading = true;
  try {
    document.body.append(frame);
  } finally {
    settings.enableIframePageLoading = existing;
  }
  const doc = frame.contentDocument;
  const browser = frame.contentWindow;
  if (!doc || !browser) throw new Error("Could not create Parts & supplies test document");
  const runtime = installRuntime(doc, {
    installed: [
      { id: "printers", apiBase: "/api/printers/" },
      { id: "host", apiBase: "/api/" },
    ],
    fetch: async (url, init) => fetch(url, init),
  });
  runtime.setSession(session);
  browser.customElements.define("printers-parts", element);
  const node = doc.createElement("printers-parts");
  if (!(node instanceof element)) throw new Error("Parts & supplies is not registered");
  node.fittedPrinter = fittedPrinter;
  cleanup.push(() => {
    node.remove();
    runtime.setSession(null);
    frame.remove();
  });
  doc.body.append(node);
  return { screen: within(node), node, runtime };
}

export function list(items: Item[] = [nozzle]) {
  const answer: Inventory = { items, models: modelChoices, categories: categoryChoices };
  return Response.json(answer);
}

export function detail(item = nozzle, history: Movement[] = [opening]) {
  const answer: ItemDetail = { item, history };
  return Response.json(answer);
}

export function missing() {
  return new Response(null, { status: 404 });
}

type Screen = ReturnType<typeof mount>["screen"];

export async function openItem(screen: Screen) {
  fireEvent.click(await screen.findByRole("button", { name: /^Nextruder nozzle\b/ }));
  await screen.findByRole("region", { name: "Stock" });
}

export async function openForm(screen: Screen, button: "Change count" | "Edit item" | "Add item") {
  const action = await screen.findByRole("button", { name: button });
  await waitFor(() => expect(action.hasAttribute("disabled")).toBe(false));
  fireEvent.click(action);
  return within(await screen.findByRole("form"));
}

export function input(scope: ReturnType<typeof within>, label: string, value: string) {
  fireEvent.input(scope.getByLabelText(label), { target: { value } });
}
