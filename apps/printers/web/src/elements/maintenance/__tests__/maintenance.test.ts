import { afterEach, expect, test } from "bun:test";
import { type BrowserRuntime, installRuntime, type Session } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { Entry, Log } from "../api";
import { element } from "../maintenance";

const user: Session = { epoch: 1, access: { profile: "grace", role: "user", version: 2, printer_ids: ["atlas"] } };
const atlas = { id: "atlas", name: "Atlas", model: "Snapmaker U1", location: "Lab" };
const entry: Entry = {
  id: "cleaned",
  printer_id: atlas.id,
  author_id: "grace",
  work: "Cleaned the sheet",
  performed_on: "2024-12-12",
  logged_at: "2024-12-20T10:00:00Z",
  part: null,
  note: null,
  can_correct: true,
};

let dispose: (() => Promise<void>) | undefined;

afterEach(async () => {
  await dispose?.();
  dispose = undefined;
});

function mount(fetch: (url: string, init: RequestInit) => Response | Promise<Response>) {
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
  const runtime: BrowserRuntime = installRuntime(doc, {
    installed: [
      { id: "printers", apiBase: "/api/printers/" },
      { id: "host", apiBase: "/api/" },
    ],
    fetch: async (url, init) =>
      url === "/api/people/grace/name" ? Response.json({ name: "Grace" }) : fetch(url, init),
  });
  runtime.setSession(user);
  browser.customElements.define("printers-maintenance", element);
  const node = doc.createElement("printers-maintenance") as InstanceType<typeof element>;
  dispose = async () => {
    doc.body.replaceChildren();
    runtime.setSession(null);
    frame.remove();
    await node.updateComplete;
  };
  doc.body.append(node);
  return { node, screen: within(node), runtime };
}

function answer(entries: readonly Entry[]) {
  const log: Log = { printers: [atlas], entries };
  return Response.json(log);
}

test("the empty log can add backdated work and resolve the signed-in author's name", async () => {
  let entries: readonly Entry[] = [];
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance") return answer(entries);
    if (url === "/api/printers/atlas/maintenance" && init.method === "POST") {
      expect(new Headers(init.headers).get("X-Prism3D-If-Maintenance-Access")).toBe("grace:2");
      expect(JSON.parse(String(init.body))).toEqual({
        work: entry.work,
        performed_on: "2024-12-12",
        part: "AMS 2",
        note: null,
      });
      entries = [{ ...entry, part: "AMS 2" }];
      return new Response(null, { status: 201 });
    }
    return new Response(null, { status: 404 });
  });
  await waitFor(() => expect(screen.getByRole("status").getAttribute("data-result")).toBe("empty-log"));
  fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
  const form = within(await screen.findByRole("form", { name: "Add entry" }));
  fireEvent.input(form.getByLabelText("What was done"), { target: { value: entry.work } });
  fireEvent.input(form.getByLabelText("Date"), { target: { value: "2024-12-12" } });
  fireEvent.input(form.getByLabelText("Part of the printer (optional)"), { target: { value: "AMS 2" } });
  fireEvent.click(form.getByRole("button", { name: "Add entry" }));
  const saved = within(await screen.findByRole("article", { name: entry.work }));
  expect(saved.getByRole("link", { name: atlas.name }).getAttribute("href")).toBe(
    "/printers/maintenance?printer=atlas",
  );
  expect(saved.getByRole("heading").textContent).toBe("Cleaned the sheet · AMS 2");
  await saved.findByText("Grace", { exact: true });
});

test("a User can see another person's record without a correction action", async () => {
  const { screen } = mount(() => answer([{ ...entry, author_id: "ada", can_correct: false }]));
  const record = within(await screen.findByRole("article", { name: entry.work }));
  expect(record.queryAllByRole("button", { name: "Correct" })).toHaveLength(0);
});

test("retrying a failed history read can show that no printers are available", async () => {
  let available = false;
  const { screen } = mount(() =>
    available ? Response.json({ printers: [], entries: [] }) : new Response(null, { status: 503 }),
  );
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("load_failed");
  available = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.getByRole("status").getAttribute("data-result")).toBe("empty-fleet"));
  expect(screen.queryByRole("button", { name: "Add entry" })).toBeNull();
  expect(screen.queryByRole("navigation", { name: "History by printer" })).toBeNull();
});

test("an access change during correction hides the old history rather than resending the edit", async () => {
  let writes = 0;
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance") return answer([entry]);
    if (url === "/api/printers/atlas/maintenance/cleaned" && init.method === "PUT") {
      writes += 1;
      expect(JSON.parse(String(init.body)).note).toBe("Changed gasket");
      return new Response(null, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  const form = within(await screen.findByRole("form", { name: "Correct entry" }));
  fireEvent.input(form.getByLabelText("Note (optional)"), { target: { value: "Changed gasket" } });
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("maintenance_access_changed");
  expect(screen.queryByRole("form")).toBeNull();
  expect(screen.queryByRole("article", { name: entry.work })).toBeNull();
  expect(writes).toBe(1);
});

test("entry removal can be canceled and retried without losing the edit draft", async () => {
  let entries: readonly Entry[] = [entry];
  let refuse = true;
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance") return answer(entries);
    if (url === "/api/printers/atlas/maintenance/cleaned" && init.method === "DELETE") {
      if (refuse) return new Response(null, { status: 500 });
      entries = [];
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  const edit = within(await screen.findByRole("form", { name: "Correct entry" }));
  fireEvent.input(edit.getByLabelText("Note (optional)"), { target: { value: "Unsaved note" } });
  fireEvent.click(edit.getByRole("button", { name: "Remove entry" }));
  let confirm = within(await screen.findByRole("region", { name: "Remove entry" }));
  fireEvent.click(confirm.getByRole("button", { name: "Cancel" }));
  const restored = within(await screen.findByRole("form", { name: "Correct entry" }));
  expect(restored.getByLabelText<HTMLTextAreaElement>("Note (optional)").value).toBe("Unsaved note");
  fireEvent.click(restored.getByRole("button", { name: "Remove entry" }));
  confirm = within(await screen.findByRole("region", { name: "Remove entry" }));
  fireEvent.click(confirm.getByRole("button", { name: "Remove entry" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("failed");
  refuse = false;
  fireEvent.click(confirm.getByRole("button", { name: "Remove entry" }));
  await waitFor(() => expect(screen.queryByRole("article", { name: entry.work })).toBeNull());
  expect((await screen.findByRole("status")).getAttribute("data-result")).toBe("empty-log");
});

test("a replacement session closes the editor without showing the earlier profile's entries", async () => {
  const { screen, runtime } = mount(() => answer([entry]));
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  await screen.findByRole("form", { name: "Correct entry" });
  runtime.setSession(null);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("no_access");
  expect(screen.queryByRole("form")).toBeNull();
  expect(screen.queryByRole("article", { name: entry.work })).toBeNull();
});

test("leaving Maintenance does not try to focus its detached history heading", async () => {
  const { node, screen } = mount(() => answer([entry]));
  const heading = await screen.findByRole("heading", { name: "Recently done" });
  let focused = false;
  heading.focus = () => {
    focused = true;
  };
  node.remove();
  await node.updateComplete;
  expect(focused).toBe(false);
});
