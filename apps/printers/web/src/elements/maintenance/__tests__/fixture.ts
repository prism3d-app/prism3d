import { afterEach } from "bun:test";
import { installRuntime, type Session } from "@prism3d/shared/runtime";
import { within } from "@testing-library/dom";
import type { Entry, Log, Printer, Task } from "../api";
import { element } from "../maintenance";
import { atlas, mockToday, user } from "./records";

export { admin, atlas, calendarTask, entry, mockToday, unavailableHours, user } from "./records";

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
