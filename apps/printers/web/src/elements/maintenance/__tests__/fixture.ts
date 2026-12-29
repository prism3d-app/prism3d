import { afterEach } from "bun:test";
import { installRuntime, type Session } from "@prism3d/shared/runtime";
import { within } from "@testing-library/dom";
import type { Entry, Log, Printer, PrintHours, Task } from "../api";
import { element } from "../maintenance";

export const user: Session = {
  epoch: 1,
  access: { profile: "grace", role: "user", version: 2, printer_ids: ["atlas"] },
};
export const admin: Session = { epoch: 1, access: { profile: "grace", role: "admin", version: 2 } };
export const unavailableHours: PrintHours = {
  source: "unavailable",
  seconds: null,
  partial: false,
  resettable: false,
  reported_seconds: null,
  reported_at: null,
  baseline_seconds: null,
  baseline_at: null,
  baseline_by: null,
};
export const atlas: Printer = {
  id: "atlas",
  name: "Atlas",
  model: "Snapmaker U1",
  location: "Lab",
  print_hours: unavailableHours,
  recommendations: null,
};
export const entry: Entry = {
  id: "cleaned",
  printer_id: atlas.id,
  author_id: "grace",
  work: "Cleaned the sheet",
  performed_on: "2024-12-12",
  logged_at: "2024-12-20T10:00:00Z",
  part: null,
  note: null,
  task_id: null,
  part_used: null,
  can_correct: true,
};
export const calendarTask: Task = {
  id: "desiccant",
  printer_id: atlas.id,
  work: "Check desiccant",
  part: "AMS 2",
  interval_count: 1,
  interval_unit: "months",
  interval_hours: null,
  created_on: "2024-01-31",
  last_done_on: null,
  due_on: "2024-02-29",
  due_at_print_seconds: null,
  print_seconds_remaining: null,
  enabled: true,
  is_due: true,
  recommendation: null,
};
export const mockToday = "2024-03-01";

let dispose: (() => Promise<void>) | undefined;

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

export function mount(
  fetch: (url: string, init: RequestInit) => Response | Promise<Response>,
  options?: { session: Session; printer: string },
) {
  const frame = document.createElement("iframe");
  const settings = Reflect.get(window, "happyDOM").settings;
  const enabled = settings.enableIframePageLoading;
  settings.enableIframePageLoading = true;
  try {
    document.body.append(frame);
  } finally {
    settings.enableIframePageLoading = enabled;
  }
  const doc = frame.contentDocument;
  const browser = frame.contentWindow;
  if (!doc || !browser) throw new Error("Could not mount isolated Maintenance document");
  const runtime = installRuntime(doc, {
    installed: [
      { id: "printers", apiBase: "/api/printers/" },
      { id: "host", apiBase: "/api/" },
    ],
    fetch: async (url, init) =>
      url === "/api/people/grace/name" ? Response.json({ name: "Grace" }) : fetch(url, init),
  });
  if (options) browser.history.replaceState(null, "", `about:/printers/maintenance?printer=${options.printer}`);
  runtime.setSession(options?.session ?? user);
  browser.customElements.define("printers-maintenance", element);
  const node = doc.createElement("printers-maintenance");
  if (!(node instanceof element)) throw new Error("Maintenance element not registered");
  dispose = async () => {
    doc.body.replaceChildren();
    runtime.setSession(null);
    frame.remove();
    await node.updateComplete;
  };
  doc.body.append(node);
  return { node, screen: within(node), runtime, browser };
}

export function answer(entries: readonly Entry[], tasks: readonly Task[] = [], printers: readonly Printer[] = [atlas]) {
  const log: Log = { printers, entries, tasks, today: mockToday };
  return Response.json(log);
}
