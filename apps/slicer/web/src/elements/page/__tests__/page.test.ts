import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { bodyId } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import type { FromWorker, Opened, ToWorker } from "../../../open/worker-side";
import { parseToolpath } from "../../../toolpath/parse";
import { element } from "../page";
import { stubMenu } from "./row-menu-fixture";

if (!customElements.get("slicer-page")) customElements.define("slicer-page", element);
if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);

const { Worker } = globalThis;
let runtime: BrowserRuntime;
let worker: Reader;

class Reader extends EventTarget {
  ended = false;
  message?: ToWorker;
  toolpathFile?: Blob;
  readonly requests: ToWorker[] = [];

  constructor() {
    super();
    worker = this;
  }

  postMessage(message: ToWorker | Blob) {
    if (message instanceof Blob) {
      this.toolpathFile = message;
      return;
    }
    this.message = message;
    this.requests.push(message);
  }

  terminate() {
    this.ended = true;
  }

  finish(result: Opened) {
    this.reply({ type: "opened", result });
  }

  reply(data: FromWorker) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

beforeEach(() => {
  Object.assign(globalThis, { Worker: Reader });
  if (worker) {
    delete worker.message;
    delete worker.toolpathFile;
  }
  runtime = new BrowserRuntime({ installed: [] });
});

afterEach(() => {
  runtime.openWork.end();
  Object.assign(globalThis, { Worker });
});

async function visit() {
  const page = new element();
  page.runtime = runtime;
  document.body.append(page);
  await page.updateComplete;
  return page;
}

const button = (name: string) => screen.getByRole("button", { name });

const savedToolpath: SavedRevision = {
  fileName: "Frame.gcode",
  projectId: "bench",
  projectTitle: "Bench",
  fileId: "frame",
  revisionId: "older",
  revision: 2,
};
const twoLayers = "G90\nM83\nG0 X0 Y0 Z0.2\n;TYPE:Outer wall\nG1 X12 E1\nG0 Z0.4\n;TYPE:Top surface\nG1 Y12 E1\n";

async function toolpathPage(viewport: () => HTMLElement | Promise<HTMLElement>, fetch: FetchApi) {
  const chooser = document.createElement("div");
  runtime = new BrowserRuntime({
    installed: [
      { id: "projects", apiBase: "/api/projects/" },
      { id: "host", apiBase: "/api/" },
    ],
    placeElement: async (_, tag) => (tag === "viewport-view" ? viewport() : chooser),
    fetch,
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  const page = await visit();
  fireEvent.click(button("From Library"));
  await waitFor(() => expect(chooser.isConnected).toBe(true));
  chooser.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail: savedToolpath }));
  return { page, chooser };
}

test("the preview shows the exact sliced revision and layer selection reuses the geometry", async () => {
  const view = new ViewportView();
  const { page } = await toolpathPage(
    () => view,
    async () => new Response(twoLayers),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(twoLayers)) }));
  const slider = await screen.findByRole("slider", { name: "Last layer" });
  await waitFor(() => expect(view.isConnected).toBe(true));
  expect(screen.getByText("Bench / Sliced revision 2")).toBeDefined();
  expect(screen.getByRole("link", { name: "Download" }).getAttribute("href")).toBe(
    "/api/projects/library/bench/revisions/older/original",
  );
  expect(screen.queryByRole("region", { name: "Plates and parts" })).toBeNull();
  expect(screen.getByRole("checkbox", { name: "Outer wall" })).toHaveProperty("checked", true);
  expect(screen.getByRole("checkbox", { name: "Top surface" })).toHaveProperty("checked", true);
  const geometry = view.bodies[1]?.geometry;
  const camera = view.camera;
  fireEvent.input(slider, { target: { value: "1" } });
  await page.updateComplete;
  expect(view.bodies.map(({ lineRange }) => lineRange)).toEqual([
    [0, 1],
    [0, 0],
  ]);
  expect(view.bodies[1]?.geometry).toBe(geometry);
  expect(view.camera).toBe(camera);
  expect(slider.getAttribute("aria-valuetext")).toBe("Layer 1 of 2, Z 0.20 mm");
  fireEvent.click(button("Hide results"));
  await page.updateComplete;
  expect(screen.queryByRole("complementary", { name: "Results" })).toBeNull();
});

test("line filters hide only selected batches and Show all keeps the current layer", async () => {
  const view = new ViewportView();
  const { page } = await toolpathPage(
    () => view,
    async () => new Response(twoLayers),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(twoLayers)) }));
  const outer = await screen.findByRole("checkbox", { name: "Outer wall" });
  await waitFor(() => expect(view.isConnected).toBe(true));
  const camera = view.camera;
  const bodies = view.bodies;
  fireEvent.click(outer);
  await page.updateComplete;
  expect(view.bodies.map(({ lineRange }) => lineRange)).toEqual([
    [0, 0],
    [0, 1],
  ]);
  const slider = screen.getByRole("slider", { name: "Last layer" });
  fireEvent.input(slider, { target: { value: "1" } });
  await page.updateComplete;
  expect(view.bodies.map(({ lineRange }) => lineRange)).toEqual([
    [0, 0],
    [0, 0],
  ]);
  fireEvent.click(button("Hide results"));
  await page.updateComplete;
  fireEvent.click(button("Results"));
  await page.updateComplete;
  expect(screen.getByRole("checkbox", { name: "Outer wall" })).toHaveProperty("checked", false);
  fireEvent.click(button("Show all"));
  await page.updateComplete;
  expect(screen.getByRole("checkbox", { name: "Outer wall" })).toHaveProperty("checked", true);
  expect(view.bodies.map(({ lineRange }) => lineRange)).toEqual([
    [0, 1],
    [0, 0],
  ]);
  expect(view.bodies.every((body, index) => body.geometry === bodies[index]?.geometry)).toBe(true);
  expect(view.camera).toBe(camera);
});

test("closing an opening preview aborts the revision read and returns to the chooser", async () => {
  const reading = Promise.withResolvers<AbortSignal | null | undefined>();
  const response = Promise.withResolvers<Response>();
  const { chooser } = await toolpathPage(
    () => new ViewportView(),
    async (_, { signal }) => {
      reading.resolve(signal);
      return response.promise;
    },
  );
  await screen.findByRole("progressbar", { name: "Opening preview" });
  fireEvent.click(button("Back to Library"));
  response.resolve(new Response(twoLayers));
  expect((await reading.promise)?.aborted).toBe(true);
  await waitFor(() => expect(chooser.isConnected).toBe(true));
  expect(screen.queryByRole("progressbar")).toBeNull();
});

test("viewport publication failure leaves a one-layer preview and the file actions usable", async () => {
  const single = twoLayers.split("G0 Z0.4")[0] ?? "";
  await toolpathPage(
    () => {
      throw new Error("Missing viewport asset");
    },
    async () => new Response(single),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(single)) }));
  expect(await screen.findByText("3D preview is unavailable.")).toBeDefined();
  expect(screen.getByText("Layer 1 of 1 · Z 0.20 mm")).toBeDefined();
  expect(screen.queryByRole("group", { name: "Layer range" })).toBeNull();
  expect(screen.getByRole("slider", { name: "Deposited move" })).toHaveProperty("disabled", true);
  expect(screen.getByRole("link", { name: "Download" })).toBeDefined();
});

test("move stepping follows file order within the layer even when a type is hidden", async () => {
  const gcode = `${twoLayers};TYPE:Outer wall\nG1 X18 E1\n;TYPE:Top surface\nG1 X24 E1\n`;
  const view = new ViewportView();
  const { page } = await toolpathPage(
    () => view,
    async () => new Response(gcode),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(gcode)) }));
  const move = await screen.findByRole("slider", { name: "Deposited move" });
  const layer = screen.getByRole("slider", { name: "Last layer" });
  await waitFor(() => expect(view.isConnected).toBe(true));
  const bodies = view.bodies;
  const camera = view.camera;
  const prefixes = () => view.bodies.map(({ lineRange }) => lineRange?.[1]);
  expect(move.getAttribute("max")).toBe("3");
  expect(move).toHaveProperty("value", "3");
  expect(prefixes()).toEqual([2, 2]);
  fireEvent.input(move, { target: { value: "1" } });
  await page.updateComplete;
  expect(prefixes()).toEqual([1, 1]);
  fireEvent.click(screen.getByRole("checkbox", { name: "Top surface" }));
  fireEvent.input(move, { target: { value: "2" } });
  await page.updateComplete;
  expect(prefixes()).toEqual([2, 0]);
  expect(move.getAttribute("max")).toBe("3");
  fireEvent.click(button("Show all"));
  await page.updateComplete;
  expect(prefixes()).toEqual([2, 1]);
  fireEvent.input(layer, { target: { value: "1" } });
  await page.updateComplete;
  expect(prefixes()).toEqual([1, 0]);
  expect(move).toHaveProperty("disabled", true);
  fireEvent.input(layer, { target: { value: "2" } });
  await page.updateComplete;
  expect(prefixes()).toEqual([2, 2]);
  expect(move).toHaveProperty("value", "3");
  expect(view.bodies.every((body, index) => body.geometry === bodies[index]?.geometry)).toBe(true);
  expect(view.camera).toBe(camera);
});

test("a layer range clips every batch without renumbering moves, reallocating geometry, or moving the camera", async () => {
  const gcode = `${twoLayers.split("G0 Z0.4")[0]}G0 Y3
G1 X18 E1
G0 Z0.4
;TYPE:Top surface
G1 Y12 E1
G0 X22
G1 X24 E1
G0 Z0.6
G1 Y15 E1
G0 X26
G1 X28 E1`;
  const view = new ViewportView();
  const { page } = await toolpathPage(
    () => view,
    async () => new Response(gcode),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(gcode)) }));
  const first = await screen.findByRole("slider", { name: "First layer" });
  const last = screen.getByRole("slider", { name: "Last layer" });
  const move = screen.getByRole("slider", { name: "Deposited move" });
  await waitFor(() => expect(view.isConnected).toBe(true));
  const geometry = view.bodies.map((body) => body.geometry);
  const camera = view.camera;
  const ranges = () => view.bodies.map(({ lineRange }) => lineRange);
  const selectValue = async (input: HTMLElement, value: number) => {
    fireEvent.input(input, { target: { value: String(value) } });
    await page.updateComplete;
  };
  expect(ranges()).toEqual([
    [0, 2],
    [0, 4],
    [0, 3],
  ]);
  await selectValue(move, 1);
  await selectValue(first, 2);
  expect(move).toHaveProperty("value", "1");
  expect(screen.getByText("Layers 2–3 · Z 0.60 mm")).toBeDefined();
  expect(ranges()).toEqual([
    [2, 2],
    [0, 3],
    [1, 2],
  ]);
  fireEvent.click(button("2–3: show last layer only"));
  await page.updateComplete;
  expect(ranges()).toEqual([
    [2, 2],
    [2, 3],
    [2, 2],
  ]);
  await selectValue(last, 1);
  expect(last).toHaveProperty("value", "3");
  expect(move).toHaveProperty("value", "1");
  fireEvent.click(button("Single layer: show layers from the start"));
  await page.updateComplete;
  await selectValue(last, 2);
  await selectValue(first, 3);
  expect(first).toHaveProperty("value", "2");
  expect(move).toHaveProperty("value", "2");
  fireEvent.click(screen.getByRole("checkbox", { name: "Travel" }));
  await page.updateComplete;
  expect(ranges()).toEqual([
    [2, 2],
    [0, 2],
    [1, 1],
  ]);
  fireEvent.click(button("Show all"));
  await page.updateComplete;
  expect(ranges()).toEqual([
    [2, 2],
    [0, 2],
    [1, 2],
  ]);
  expect(view.bodies.map((body) => body.geometry)).toEqual(geometry);
  expect(view.bodies.every((body, index) => body.geometry === geometry[index])).toBe(true);
  expect(view.camera).toBe(camera);
});

test("travel respects layer and move cutoffs and Show all leaves deposition numbers unchanged", async () => {
  const path = `${twoLayers}G0 X8\nG1 X18 E1\nG0 Y10\nG1 Y8 E1\n`;
  const view = new ViewportView();
  const { page } = await toolpathPage(
    () => view,
    async () => new Response(path),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(path)) }));
  const travel = await screen.findByRole("checkbox", { name: "Travel" });
  const move = screen.getByRole("slider", { name: "Deposited move" });
  await waitFor(() => expect(view.isConnected).toBe(true));
  const count = () => view.bodies.find(({ id }) => id === "path:travel")?.lineRange?.[1];
  expect(count()).toBe(2);
  for (const step of [1, 2, 3, 2, 1, 3]) {
    fireEvent.input(move, { target: { value: String(step) } });
    await page.updateComplete;
    expect(count()).toBe(step - 1);
  }
  fireEvent.click(travel);
  await page.updateComplete;
  expect(count()).toBe(0);
  fireEvent.click(button("Show all"));
  await page.updateComplete;
  expect(count()).toBe(2);
  expect(move).toHaveProperty("value", "3");
  fireEvent.input(screen.getByRole("slider", { name: "Last layer" }), { target: { value: "1" } });
  await page.updateComplete;
  expect(count()).toBe(0);
});

test.each([
  ["travel", `${twoLayers}${"G0 X6\nG0 X8\n".repeat(12_501)}G1 X10 E1\n`, [1, 2]],
  ["combined", `${twoLayers}G0 X6\nG1 X12 E1\nG1 X10 E1\n${"G1 X12 E1\nG1 X10 E1\n".repeat(124_998)}`, [1, 249_999]],
] as const)(
  "the %s budget omits all travel, preserves deposits, and resets on replacement",
  async (limit, gcode, counts) => {
    const view = new ViewportView();
    const replacement = `${twoLayers}G0 X8\nG1 X18 E1\n`;
    const answer = (text: string) =>
      worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(text)) }));
    const { chooser } = await toolpathPage(
      () => view,
      async (request) => new Response(String(request).includes("/next/") ? replacement : gcode),
    );
    await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
    const parsed = parseToolpath(new TextEncoder().encode(gcode));
    if (parsed.status !== "toolpath" || !parsed.path.travel) throw new Error("Missing travel in fixture");
    expect(parsed.path.travel === "omitted").toBe(limit === "travel");
    worker.dispatchEvent(new MessageEvent("message", { data: parsed }));
    await waitFor(() => expect(view.isConnected).toBe(true));
    const notice = "Travel omitted: exceeds preview limits.";
    expect(screen.queryByRole("checkbox", { name: "Travel" })).toBeNull();
    expect(screen.getByText(notice).isConnected).toBe(true);
    expect(view.bodies.map(({ lineRange }) => lineRange?.[1])).toEqual([...counts]);

    const first = worker;
    fireEvent.click(button("Open…"));
    fireEvent.click(await screen.findByRole("button", { name: "From Library" }));
    await waitFor(() => expect(chooser.isConnected).toBe(true));
    chooser.dispatchEvent(
      new CustomEvent("projects-file-chosen", {
        bubbles: true,
        detail: { ...savedToolpath, revisionId: "next", revision: 3 },
      }),
    );
    await waitFor(() => expect(worker).not.toBe(first));
    answer(replacement);
    expect(await screen.findByRole("checkbox", { name: "Travel" })).toHaveProperty("checked", true);
    expect(screen.queryByText(notice)).toBeNull();
    await waitFor(() => expect(view.bodies.map(({ lineRange }) => lineRange?.[1])).toEqual([1, 2, 1]));
  },
);

test("an unavailable revision stays named and cannot be downloaded, but can be replaced", async () => {
  const { chooser } = await toolpathPage(
    () => new ViewportView(),
    async () => new Response(null, { status: 404 }),
  );
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("library-access");
  expect(screen.getByText("Bench / Sliced revision 2")).toBeDefined();
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
  fireEvent.click(button("Open another file"));
  await waitFor(() => expect(chooser.isConnected).toBe(true));
});

test("an inaccessible linked revision leaves a link back to the same Library revision", async () => {
  const resolver = document.createElement("div");
  const reads: string[] = [];
  runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: async (_, tag) => {
      expect(tag).toBe("projects-open-revision");
      return resolver;
    },
    fetch: async (url) => {
      reads.push(url);
      return new Response(null, { status: 403 });
    },
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  history.replaceState(null, "", "/workspace/slicer?project=bench&file=frame&revision=older");
  await visit();
  await waitFor(() => expect(resolver.isConnected).toBe(true));
  resolver.dispatchEvent(new CustomEvent("projects-file-chosen", { detail: savedToolpath }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("library-access");
  expect(reads).toEqual(["/api/projects/library/bench/revisions/older/original"]);
  const back = screen.getByRole("link", { name: "Back to Library" });
  expect(back.getAttribute("href")).toBe("/workspace/library/projects/bench#revision-older");
});

test("reattaching Slicer after an interrupted linked read retries the same exact selection", async () => {
  const resolvers: HTMLElement[] = [];
  const requests: string[] = [];
  const first = Promise.withResolvers<void>();
  runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: async () => {
      const resolver = document.createElement("div");
      resolvers.push(resolver);
      return resolver;
    },
    fetch: async (url, { signal }) => {
      requests.push(url);
      if (requests.length > 1) return new Response(null, { status: 403 });
      first.resolve();
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  history.replaceState(null, "", "/workspace/slicer?project=bench&file=frame&revision=older");
  const page = await visit();
  await waitFor(() => expect(resolvers[0]?.isConnected).toBe(true));
  const choose = (at: number) =>
    resolvers[at]?.dispatchEvent(new CustomEvent("projects-file-chosen", { detail: savedToolpath }));
  choose(0);
  await first.promise;
  page.remove();
  document.body.append(page);
  await waitFor(() => expect(resolvers[1]?.isConnected).toBe(true));
  choose(1);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("library-access");
  expect(requests).toEqual(Array(2).fill("/api/projects/library/bench/revisions/older/original"));
});

test("preview transport failure retries the same original", async () => {
  const requests: string[] = [];
  await toolpathPage(
    () => new ViewportView(),
    async (url) => {
      requests.push(url);
      return requests.length === 1 ? new Response(null, { status: 503 }) : new Response(twoLayers);
    },
  );
  await screen.findByRole("alert");
  fireEvent.click(button("Try again"));
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  worker.dispatchEvent(new MessageEvent("message", { data: { status: "toolpath-unsupported" } }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("toolpath-unsupported");
  expect(requests).toEqual(Array(2).fill("/api/projects/library/bench/revisions/older/original"));
});

test.each([false, true])("a delayed viewport is placed only for the current preview (replace: %s)", async (replace) => {
  const placed = Promise.withResolvers<HTMLElement>();
  const loading = Promise.withResolvers<void>();
  let placements = 0;
  const { page, chooser } = await toolpathPage(
    () => {
      placements++;
      loading.resolve();
      return placed.promise;
    },
    async () => new Response(twoLayers),
  );
  await waitFor(() => expect(worker.toolpathFile).toBeInstanceOf(Blob));
  const answer = (text: string) =>
    worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(text)) }));
  answer(twoLayers);
  await loading.promise;
  if (replace) {
    fireEvent.click(button("Open…"));
    fireEvent.click(await screen.findByRole("button", { name: "From Library" }));
    await waitFor(() => expect(chooser.isConnected).toBe(true));
    const first = worker;
    chooser.dispatchEvent(
      new CustomEvent("projects-file-chosen", {
        bubbles: true,
        detail: { ...savedToolpath, revisionId: "next", revision: 3 },
      }),
    );
    await waitFor(() => expect(worker).not.toBe(first));
    answer(twoLayers.replace("X12", "X34"));
    await screen.findByText("Bench / Sliced revision 3");
  } else page.remove();
  const viewport = new ViewportView();
  placed.resolve(viewport);
  if (replace) {
    await waitFor(() => expect(viewport.isConnected).toBe(true));
    expect(viewport.bodies[0]?.geometry.points[3]).toBe(34);
  } else {
    await placed.promise;
    expect(viewport.isConnected).toBe(false);
    expect(viewport.bodies).toEqual([]);
  }
  expect(placements).toBe(1);
});

test("a chooser failure is retryable and an inaccessible revision never offers a download", async () => {
  const chooser = document.createElement("div");
  let placements = 0;
  runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: async () => {
      if (placements++ === 0) throw new Error("Cannot load");
      return chooser;
    },
    fetch: async () => new Response(null, { status: 404 }),
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  const page = await visit();
  fireEvent.click(button("From Library"));
  await screen.findByRole("alert");
  fireEvent.click(button("Try again"));
  await waitFor(() => expect(chooser.isConnected).toBe(true));
  chooser.dispatchEvent(
    new CustomEvent("projects-file-chosen", {
      bubbles: true,
      detail: {
        fileName: "Part.3mf",
        projectId: "p1",
        projectTitle: "Bench",
        fileId: "f1",
        revisionId: "older",
        revision: 1,
      },
    }),
  );
  await waitFor(() => expect(screen.getByRole("alert").dataset["error"]).toBe("library-access"));
  expect(screen.queryByRole("link", { name: "Download this revision" })).toBeNull();
  expect(page.querySelector("viewport-view")).toBeNull();
});

test("choosing from the published Library keeps provenance and a damaged file's exact download", async () => {
  const chooser = document.createElement("div");
  chooser.className = "fixture-chooser";
  runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: async () => chooser,
    fetch: async () => new Response("damaged"),
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  await visit();
  fireEvent.click(button("From Library"));
  await waitFor(() => expect(chooser.isConnected).toBe(true));
  const send = (fileName: string) =>
    chooser.dispatchEvent(
      new CustomEvent("projects-file-chosen", {
        bubbles: true,
        detail: { fileName, projectId: "p1", projectTitle: "Bench", fileId: "f1", revisionId: "older", revision: 2 },
      }),
    );
  send("Toolpath.bgcode");
  expect(chooser.isConnected).toBe(true);
  send("Bracket.stp");
  await waitFor(() => expect(worker.message).toMatchObject({ type: "open", name: "Bracket.stp" }));
  worker.finish({ status: "damaged" });
  await waitFor(() => expect(screen.getByRole("alert").dataset["error"]).toBe("damaged"));
  expect(screen.getByRole("link", { name: "Download this revision" }).getAttribute("href")).toBe(
    "/api/projects/library/p1/revisions/older/original",
  );
  fireEvent.click(button("Choose another file"));
  await waitFor(() => expect(chooser.isConnected).toBe(true));
  chooser.dispatchEvent(new CustomEvent("projects-choose-cancel", { bubbles: true }));
  await waitFor(() => expect(document.activeElement).toBe(button("From Library")));
});

test("a held Library model asks to reopen the exact revision after access is reverified", async () => {
  const chooser = document.createElement("div");
  const reads: string[] = [];
  runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: async () => chooser,
    fetch: async (url, { method }) => {
      if (!method || method === "GET") reads.push(url);
      return new Response("source mesh");
    },
  });
  const session = { epoch: 1, access: { role: "admin" as const, profile: "maker", version: 1 } };
  runtime.setSession(session);
  const page = await visit();
  fireEvent.click(button("From Library"));
  await waitFor(() => expect(chooser.isConnected).toBe(true));
  chooser.dispatchEvent(
    new CustomEvent("projects-file-chosen", { bubbles: true, detail: { ...savedToolpath, fileName: "Frame.stl" } }),
  );
  await waitFor(() => expect(worker.message).toMatchObject({ type: "open", name: "Frame.stl" }));
  const result = {
    status: "ready",
    format: "stl",
    plates: [{ number: 1, name: null, items: 1, outside: 0 }],
    warnings: 0,
    notes: 0,
  } as const;
  worker.finish(result);
  await screen.findByRole("region", { name: "Setup" });
  const previous = worker;
  page.remove();
  runtime.setSession(null);
  runtime.setSession(session);
  document.body.append(page);
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("library-access");
  expect(previous.ended).toBe(true);
  expect(screen.queryByRole("region", { name: "Plates and parts" })).toBeNull();
  expect(reads).toEqual(["/api/projects/library/bench/revisions/older/original"]);

  fireEvent.click(button("Try again"));
  await waitFor(() => expect(worker).not.toBe(previous));
  expect(worker.message).toMatchObject({ type: "open", name: "Frame.stl" });
  worker.finish(result);
  await screen.findByRole("region", { name: "Setup" });
  expect(reads).toEqual(Array(2).fill("/api/projects/library/bench/revisions/older/original"));
});

function select(file?: File) {
  const input = screen.getByLabelText("Device file");
  fireEvent.change(input, { target: { files: file ? [file] : [] } });
}

test.each([false, true])(
  "cancel a device toolpath and ignore its late result, Library installed: %s",
  async (library) => {
    if (library) runtime = new BrowserRuntime({ installed: [{ id: "projects", apiBase: "/api/projects/" }] });
    await visit();
    const file = new File([twoLayers], "Frame.gcode");
    select(file);
    const opening = await screen.findByRole("button", { name: "Back to files" });
    expect(worker.toolpathFile).toBe(file);
    expect(document.activeElement).toBe(opening);
    if (library) fireEvent.keyDown(opening, { key: "Escape" });
    else fireEvent.click(opening);
    worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(twoLayers)) }));
    await waitFor(() => expect(document.activeElement).toBe(button("From this device")));
    expect(worker.ended).toBe(true);
    expect(screen.queryByRole("region", { name: "Toolpath preview" })).toBeNull();
  },
);

test.each([
  "toolpath-invalid",
  "toolpath-unreadable",
  "toolpath-empty",
  "toolpath-unsupported",
  "toolpath-large",
] as const)("a device preview refusal %s focuses replacement, not a download or retry", async (status) => {
  await visit();
  select(new File([twoLayers], "Frame.gcode"));
  await screen.findByRole("button", { name: "Back to files" });
  worker.dispatchEvent(new MessageEvent("message", { data: { status } }));
  expect((await screen.findByRole("alert")).dataset["error"]).toBe(status);
  const replace = button("Open another file");
  expect(document.activeElement).toBe(replace);
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
});

test("a device worker fault retries the same local file", async () => {
  await visit();
  const file = new File([twoLayers], "Frame.gcode");
  select(file);
  await screen.findByRole("button", { name: "Back to files" });
  const previous = worker;
  previous.dispatchEvent(new Event("error"));
  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(document.activeElement).toBe(retry);
  fireEvent.click(retry);
  await screen.findByRole("button", { name: "Back to files" });
  expect(previous.ended).toBe(true);
  expect(worker).not.toBe(previous);
  expect(worker.toolpathFile).toBe(file);
});

test("choosing a device file immediately offers Cancel, even before the first worker message", async () => {
  const page = await visit();
  expect(button("From this device").hasAttribute("disabled")).toBe(false);
  expect(screen.queryByRole("button", { name: "From Library" })).toBeNull();
  select();
  expect(runtime.openWork.sessions).toHaveLength(0);
  const file = new File(["model"], "Bracket.step");
  button("From this device").focus();
  select(file);
  await page.updateComplete;
  expect(worker.message).toEqual({ type: "open", name: file.name, file });
  expect(screen.getByRole("progressbar", { name: "Opening Bracket.step" }).hasAttribute("value")).toBe(false);
  expect(document.activeElement).toBe(button("Cancel"));
  fireEvent.click(button("Cancel"));
  expect(worker.ended).toBe(true);
  worker.finish({ status: "damaged" });
  await page.updateComplete;
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.activeElement).toBe(button("From this device"));
  expect(runtime.openWork.sessions).toHaveLength(0);
});

test.each([
  { status: "damaged", at: "" },
  { status: "unsafe", at: "" },
  { status: "too-large" },
  { status: "capacity" },
  { status: "unreadable" },
  { status: "sliced" },
  { status: "unsupported" },
  { status: "no-solids" },
  { status: "invalid-solid", name: "Cover", number: 2 },
  { status: "invalid-solid", name: null, number: 3 },
  { status: "out-of-date" },
  { status: "no-result" },
] as const)("a %p refusal names the file and offers another choice", async (reason) => {
  const page = await visit();
  const file = new File([], "Spool holder.3mf");
  select(file);
  await page.updateComplete;
  worker.finish(reason);
  await page.updateComplete;
  const alert = screen.getByRole("alert");
  expect(alert.dataset["error"]).toBe(reason.status);
  expect(within(alert).getByText(file.name).hidden).toBe(false);
  expect(within(alert).queryByRole("link")).toBeNull();
  if (reason.status === "invalid-solid") {
    expect(within(alert).getByText(reason.name ?? "Part 3").hidden).toBe(false);
  }
  expect(document.activeElement).toBe(button("Choose another file"));
  expect(worker.ended).toBe(true);
  select(file);
  await page.updateComplete;
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("progressbar")).toBeDefined();
  page.remove();
  expect(worker.ended).toBe(true);
});

test("a worker failure retries the original device file in a fresh session", async () => {
  const page = await visit();
  const file = new File([], "Flange.stl");
  select(file);
  const failed = worker;
  failed.dispatchEvent(new Event("error"));
  await page.updateComplete;
  expect(screen.getByRole("alert").dataset["error"]).toBe("failed");
  fireEvent.click(button("Try again"));
  await page.updateComplete;
  expect(worker).not.toBe(failed);
  expect(worker.message).toEqual({ type: "open", name: file.name, file });
  expect(screen.getByRole("progressbar").hidden).toBe(false);
});

test("only an installed CAD can help with a stale design, without passing the file", async () => {
  runtime = new BrowserRuntime({ installed: [{ id: "cad", apiBase: "/api/cad/" }] });
  const page = await visit();
  select(new File([], "Old.cad"));
  worker.finish({ status: "out-of-date" });
  await page.updateComplete;
  expect(screen.getByRole("link", { name: "Open in CAD" }).getAttribute("href")).toBe("/workspace/cad");
  expect(worker.ended).toBe(true);
  page.remove();
  expect(runtime.openWork.sessions).toHaveLength(0);
});

test("a phone bookmark links to installed Library and Help instead of offering a file picker", async () => {
  const dom: unknown = Reflect.get(window, "happyDOM");
  if (!dom || typeof dom !== "object" || !("setViewport" in dom) || typeof dom.setViewport !== "function") {
    throw new Error("Expected Happy DOM viewport controls");
  }
  const { innerWidth } = window;
  runtime = new BrowserRuntime({
    installed: [
      { id: "projects", apiBase: "/api/projects/" },
      { id: "help", apiBase: "/api/help/" },
    ],
  });
  try {
    dom.setViewport({ width: 390 });
    const page = await visit();
    expect(page.hasAttribute("data-fill")).toBe(false);
    expect(screen.queryByLabelText("Device file")).toBeNull();
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
      "/workspace/library",
      "/help/slicer/open-model",
    ]);
  } finally {
    dom.setViewport({ width: innerWidth });
  }
});

test("the navigator searches other plates without changing selection and ignores superseded results", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [
      { number: 1, name: "Base", items: 0, outside: 0 },
      { number: 2, name: "Clips", items: 2, outside: 0 },
    ],
  });
  await page.updateComplete;
  expect(screen.queryByRole("region", { name: "Plates and parts" })).toBeNull();
  fireEvent.click(button("Plates & parts"));
  const search = await screen.findByRole("searchbox", { name: "Find a plate or part" });
  expect(document.activeElement).toBe(search);
  fireEvent.input(search, { target: { value: "washer" } });
  const stale = worker.message;
  fireEvent.input(search, { target: { value: "  BoLT " } });
  const first = worker.message;
  if (first?.type !== "items" || stale?.type !== "items") throw new Error("Search did not read the other plate");
  worker.reply({ type: "items", id: first.id, rows: [{ name: "Nut", index: 0, printable: true }] });
  await waitFor(() => expect(worker.message).toMatchObject({ type: "items", offset: 1 }));
  const second = worker.message;
  if (second?.type !== "items") throw new Error("Missing second page");
  worker.reply({ type: "items", id: second.id, rows: [{ name: "Bolt", index: 1, printable: true }] });
  worker.reply({ type: "items", id: stale.id, rows: [] });
  const clips = await screen.findByRole("button", { name: "Plate 02 Clips" });
  expect(clips.getAttribute("aria-pressed")).toBe("false");
  expect(screen.queryByRole("button", { name: "Plate 01 Base" })).toBeNull();
  fireEvent.click(clips);
  await page.updateComplete;
  expect(within(screen.getByRole("list", { name: "Parts on plate 02" })).getAllByRole("listitem")).toHaveLength(1);
  fireEvent.keyDown(search, { key: "Escape" });
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Plates & parts"));
  expect(screen.getByRole("combobox", { name: "Active plate" })).toHaveProperty("value", "plate2");
});

test("a failed part search can retry, clear and switch plates without editing", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [
      { number: 1, name: "Clips", items: 1, outside: 0 },
      { number: 2, name: "Base", items: 0, outside: 0 },
    ],
  });
  await page.updateComplete;
  fireEvent.click(button("Plates & parts"));
  const search = await screen.findByRole("searchbox");
  fireEvent.input(search, { target: { value: "base" } });
  const first = worker.message;
  if (first?.type !== "items") throw new Error("Missing search request");
  worker.reply({ type: "items", id: first.id, rows: [] });
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  const second = worker.message;
  if (second?.type !== "items" || second.id === first.id) throw new Error("Missing retry");
  worker.reply({ type: "items", id: second.id, rows: [{ name: "Clip", index: 0, printable: true }] });
  await waitFor(() => expect(screen.queryAllByRole("alert")).toHaveLength(0));
  expect((await screen.findByRole("button", { name: "Plate 02 Base" })).getAttribute("aria-pressed")).toBe("false");
  fireEvent.input(search, { target: { value: "" } });
  await page.updateComplete;
  fireEvent.change(screen.getByRole("combobox", { name: "Active plate" }), { target: { value: "plate2" } });
  await page.updateComplete;
  expect(button("Plate 02 Base").getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button("Close"));
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Plates & parts"));
  expect(button("Undo").getAttribute("aria-disabled")).toBe("true");
});

test("the selected plate and its next page win over a late reply from the first plate", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [
      { number: 1, name: "Holder", items: 1, outside: 0 },
      { number: 2, name: "Clips", items: 2, outside: 0 },
    ],
  });
  await page.updateComplete;
  const initial = worker.message;
  fireEvent.click(button("Plates & parts"));
  await page.updateComplete;
  fireEvent.click(button("Plate 02 Clips"));
  const second = worker.message;
  if (initial?.type !== "items" || second?.type !== "items") throw new Error("Missing plate request");
  worker.reply({ type: "items", id: second.id, rows: [{ index: 1, name: "Clip", printable: true }] });
  worker.reply({ type: "items", id: initial.id, rows: [{ index: 0, name: "Old", printable: true }] });
  fireEvent.click(await screen.findByRole("button", { name: "Show more parts" }));
  const next = worker.message;
  if (next?.type !== "items") throw new Error("Missing next page");
  expect([next.plate, next.offset]).toEqual([2, 1]);
  worker.reply({ type: "items", id: next.id, rows: [{ index: 2, name: null, printable: false }] });
  const parts = within(await screen.findByRole("list", { name: "Parts on plate 02" }));
  await parts.findByText("Part 3");
  expect(parts.getByText("Clip").hidden).toBe(false);
  expect(parts.queryByText("Old")).toBeNull();
  expect(parts.getAllByRole("listitem")).toHaveLength(2);
});

test("a confirmed move out of a locked plate selects and focuses the newly created plate", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [{ number: 1, name: "Holder", items: 1, outside: 0 }],
  });
  await page.updateComplete;
  const items = worker.message;
  if (items?.type !== "items") throw new Error("Missing original plate request");
  worker.reply({
    type: "items",
    id: items.id,
    rows: [{ index: 0, name: "Clip", printable: true, ref: { source: 0, plate: 1, index: 0 } }],
  });
  fireEvent.click(button("Plates & parts"));
  const actions = await screen.findByRole("button", { name: "Actions for Clip" });
  const plateActions = button("Plate 01 actions");
  const plateMenu = within(stubMenu(plateActions));
  fireEvent.click(plateActions);
  fireEvent.click(plateMenu.getByRole("menuitem", { name: "Lock", hidden: true }));
  await page.updateComplete;
  const partMenu = within(stubMenu(actions));
  fireEvent.click(actions);
  fireEvent.click(partMenu.getByRole("menuitem", { name: "Move to another plate…", hidden: true }));
  fireEvent.click(button("New plate"));
  const confirmation = screen.getByRole("dialog", { name: "Move out of locked plate" });
  expect(within(confirmation).getByText(/Plate 01 stays locked/).isConnected).toBe(true);
  fireEvent.click(within(confirmation).getByRole("button", { name: "Move" }));
  await page.updateComplete;
  expect(button("Plate 02 Holder").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement).toBe(button("Plate 02 actions"));
  expect(button("Plate 01 Holder").getAttribute("aria-describedby")).toBe("plate1-lock");
});

test("unsupported items stay identifiable as the next page of notices arrives", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 6,
    notes: 0,
    plates: [{ number: 1, name: "Base", items: 0, outside: 0 }],
  });
  await page.updateComplete;
  const start = worker.message;
  if (start?.type !== "warnings") throw new Error("Missing notices");
  worker.reply({
    type: "warnings",
    id: start.id,
    rows: [
      { kind: "settings", path: "profile", key: "material" },
      { kind: "modifier", object: 42 },
      { kind: "layout", plates: [1] },
      { kind: "paint", path: "model", object: 42, attribute: "paint_seam", count: 3 },
      { kind: "collapsed", path: "3D/Frame.model", object: 17, count: 1 },
    ],
  });
  const more = await screen.findByRole("button", { name: "Show more items" });
  await waitFor(() => expect(more).toHaveProperty("disabled", false));
  fireEvent.click(more);
  const next = worker.message;
  if (next?.type !== "warnings") throw new Error("Missing next page");
  expect(next.offset).toBe(5);
  worker.reply({ type: "warnings", id: next.id, rows: [{ kind: "feature", path: "model", feature: "texture" }] });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Show more items" })).toBeNull());
  const prompt = screen.getByRole("region", { name: "Opening with warnings" });
  expect(noticeKinds(prompt)).toEqual(["settings", "modifier", "layout", "paint", "collapsed", "feature"]);
  expect(within(prompt).getByText("3D/Frame.model").hidden).toBe(false);
  expect(screen.queryByRole("region", { name: "Plates and parts" })).toBeNull();
  expect(worker.requests.filter(({ type }) => type === "preview")).toEqual([]);
});

test("cancelling an unreviewed file leaves a same-name replacement free of its warnings", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  const previous = worker;
  const plate = { number: 1, name: "Base", items: 0, outside: 0 };
  previous.finish({ status: "ready", format: "3mf", warnings: 1, notes: 0, plates: [plate] });
  const prompt = await screen.findByRole("region", { name: "Opening with warnings" });
  const continueButton = within(prompt).getByRole("button", { name: "Continue with warnings" });
  expect(continueButton.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(continueButton);
  await page.updateComplete;
  expect(screen.queryByRole("region", { name: "Plates and parts" })).toBeNull();
  const request = previous.message;
  if (request?.type !== "warnings") throw new Error("Missing warning request");
  fireEvent.keyDown(continueButton, { key: "Escape" });
  await screen.findByRole("button", { name: "From this device" });
  select(new File([], "Kit.3mf"));
  previous.reply({ type: "warnings", id: request.id, rows: [{ kind: "settings", path: "obsolete", key: null }] });
  worker.finish({ status: "ready", format: "3mf", warnings: 0, notes: 0, plates: [plate] });
  await screen.findByRole("region", { name: "Setup" });
  expect(previous.ended).toBe(true);
  expect(screen.queryByRole("region", { name: "Opening with warnings" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review items" })).toBeNull();
});

function noticeKinds(group: HTMLElement) {
  const rows = group.querySelectorAll<HTMLElement>("[data-notice]");
  return [...rows].filter((row) => row.textContent?.trim()).map((row) => row.dataset["notice"]);
}

test("the STL notices distinguish missing triangles from attributes", async () => {
  const page = await visit();
  select(new File([], "Part.stl"));
  worker.finish({
    status: "ready",
    format: "stl",
    warnings: 2,
    notes: 0,
    plates: [{ number: 1, name: null, items: 1, outside: 0 }],
  });
  await page.updateComplete;
  const next = worker.requests.find((request) => request.type === "warnings");
  if (!next) throw new Error("Missing notices");
  worker.reply({ type: "warnings", id: next.id, rows: [{ kind: "collapsed", count: 2 }, { kind: "stl-attributes" }] });
  const prompt = screen.getByRole("region", { name: "Opening with warnings" });
  await waitFor(() => expect(noticeKinds(prompt)).toEqual(["collapsed", "stl-attributes"]));
});

test("continued STEP warnings stay reviewable, with only the affected occurrence marked", async () => {
  const page = await visit();
  select(new File([], "Tray.step"));
  worker.finish({
    status: "ready",
    format: "step",
    plates: [{ number: 1, name: null, items: 2, outside: 0 }],
    warnings: 1,
    notes: 3,
  });
  await page.updateComplete;
  const warning = worker.message;
  if (warning?.type !== "warnings" || warning.offset !== 0) throw new Error("Missing opening warnings");
  worker.reply({ type: "warnings", id: warning.id, rows: [{ kind: "step-shape", name: "Screw", count: 1 }] });
  const prompt = screen.getByRole("region", { name: "Opening with warnings" });
  await waitFor(() => expect(noticeKinds(prompt)).toEqual(["step-shape"]));
  fireEvent.click(button("Continue with warnings"));
  const items = worker.requests.find((message) => message.type === "items");
  const notes = worker.requests.find((message) => message.type === "warnings" && message.offset === 1);
  if (!items || notes?.type !== "warnings") throw new Error("Missing plate or notices");
  worker.reply({
    type: "items",
    id: items.id,
    rows: [
      { index: 0, name: "Screw", printable: true },
      { index: 1, name: "Screw", printable: true, warning: true },
    ],
  });
  worker.reply({
    type: "warnings",
    id: notes.id,
    rows: [
      { kind: "step-gaps", name: null, number: 1, count: 1 },
      { kind: "step", name: "Guide", geometry: "surface", count: 3 },
      { kind: "step-lines" },
    ],
  });
  const dismiss = await screen.findByRole("button", { name: "Dismiss notes" });
  const noteGroup = dismiss.closest<HTMLElement>('[data-group="notes"]');
  if (!noteGroup) throw new Error("Missing grouped notes");
  expect(noticeKinds(noteGroup)).toEqual(["step-gaps", "step", "step-lines"]);
  expect(button("Review items")).toBeDefined();
  fireEvent.click(button("Plates & parts"));
  await page.updateComplete;
  expect(screen.getAllByRole("button", { name: "Review warnings for Screw" })).toHaveLength(1);
  fireEvent.click(dismiss);
  await page.updateComplete;
  expect(screen.queryByRole("button", { name: "Dismiss notes" })).toBeNull();
  fireEvent.click(button("Dismiss warning"));
  await page.updateComplete;
  expect(screen.queryByRole("button", { name: "Dismiss warning" })).toBeNull();
  page.remove();
  await visit();
  expect(screen.queryByRole("region", { name: "Opening with warnings" })).toBeNull();
  expect(button("Review items")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Dismiss warning" })).toBeNull();
  fireEvent.click(button("Review warnings for Screw"));
  expect(noticeKinds(screen.getByRole("dialog", { name: "Unreadable items" }))).toEqual(["step-shape"]);
});

test("leaving keeps a ready browser copy, but Open… releases it before starting the next", async () => {
  const page = await visit();
  select(new File([], "First.stl"));
  const first = worker;
  first.finish({
    status: "ready",
    format: "stl",
    plates: [{ number: 1, name: null, items: 1, outside: 0 }],
    warnings: 0,
    notes: 0,
  });
  page.remove();
  const returned = await visit();
  expect(screen.getByText("First.stl")).toBeDefined();
  expect(first.ended).toBe(false);
  fireEvent.click(button("Open…"));
  await returned.updateComplete;
  expect(first.ended).toBe(true);
  select(new File([], "Second.stl"));
  await returned.updateComplete;
  expect(screen.getByRole("progressbar", { name: "Opening Second.stl" })).toBeDefined();
  runtime.openWork.end();
  await returned.updateComplete;
  expect(worker.ended).toBe(true);
  expect(button("From this device")).toBeDefined();
});

test("only the newest selected plate is requested while a preview copy is in flight", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [1, 2, 3].map((number) => ({ number, name: null, items: 0, outside: 0 })),
  });
  await page.updateComplete;
  fireEvent.click(button("Plates & parts"));
  await page.updateComplete;
  fireEvent.click(button("Plate 02"));
  fireEvent.click(button("Plate 03"));
  const requests = () => worker.requests.filter((request) => request.type === "preview");
  expect(requests().map(({ plate }) => plate)).toEqual([1]);
  const first = requests()[0];
  if (!first) throw new Error("Missing initial plate request");
  const settings = { printer: null, surface: null, material: null, process: null };
  worker.reply({
    type: "preview",
    id: first.id,
    settings,
    result: {
      status: "ready",
      bed: [
        [0, 0],
        [1, 0],
        [0, 1],
      ],
      area: [
        [0, 0, 0],
        [1, 1, 0],
      ],
      bodies: [{ id: bodyId("old"), geometry: { points: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) } }],
      occurrences: [],
    },
  });
  await waitFor(() => expect(requests().map(({ plate }) => plate)).toEqual([1, 3]));
  const current = requests()[1];
  if (!current) throw new Error("Missing current plate request");
  worker.reply({ type: "preview", id: current.id, settings, result: { status: "too-large" } });
  await waitFor(() => expect(page.querySelector("[data-preview]")?.getAttribute("data-preview")).toBe("too-large"));
  expect(button("Plate 03").getAttribute("aria-pressed")).toBe("true");
});

test("fit feedback stays with the current plate and identifies the offending occurrence without relying on color", async () => {
  const page = await visit();
  select(new File([], "Kit.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [1, 2].map((number) => ({ number, name: null, items: 1, outside: 0 })),
  });
  await page.updateComplete;
  fireEvent.click(button("Plates & parts"));
  const requests = () => worker.requests.filter((request) => request.type === "fit");
  const first = requests()[0];
  const items = worker.requests.find(({ type }) => type === "items");
  if (!first || items?.type !== "items") throw new Error("Missing plate requests");
  const part = { source: 0, plate: 1, index: 0 };
  worker.reply({ type: "items", id: items.id, rows: [{ index: 0, name: "Rail", printable: true, ref: part }] });
  const fit = { unverified: false, outside: [{ part, name: "Rail" }] };
  worker.reply({ type: "fit", id: first.id, result: fit });
  const pageView = within(page);
  const blocked = () => pageView.getByText(/Slicing blocked/, { selector: "[data-volume-status]" });
  await waitFor(() => expect(blocked().tabIndex).toBe(0));
  expect(within(blocked()).getByText("Reference only")).toBeDefined();
  expect(within(blocked()).getByText("Printer fit is unknown.")).toBeDefined();
  expect(pageView.getByText("Outside", { selector: '[aria-label="Outside build volume"]' })).toBeDefined();
  expect(pageView.getByText(/Rail/, { selector: "[data-volume-notice]" })).toBeDefined();

  fireEvent.click(button("Plate 02"));
  await page.updateComplete;
  const second = requests()[1];
  if (!second) throw new Error("Missing sibling check");
  expect(pageView.getByText(/Checking build volume/, { selector: "[data-volume-status]" })).toBeDefined();
  expect(page.querySelector("[data-volume-notice]")).toBeNull();
  fireEvent.click(button("Plate 01"));
  worker.reply({ type: "fit", id: second.id, result: { outside: [], unverified: true } });
  await waitFor(() => expect(blocked()).toBeDefined());
  fireEvent.click(button("Plate 02"));
  await pageView.findByText(/Part fit could not be checked/, { selector: "[data-volume-status]" });
});

test("the placed view receives only the selected drawing and panels do not replace it", async () => {
  const view = new ViewportView();
  const fit = mock();
  view.fit = fit;
  runtime = new BrowserRuntime({
    installed: [{ id: "host", apiBase: "/api/" }],
    placeElement: async () => view,
  });
  const page = await visit();
  select(new File([], "Bracket.3mf"));
  worker.finish({
    status: "ready",
    format: "3mf",
    warnings: 0,
    notes: 0,
    plates: [1, 2].map((number) => ({ number, name: null, items: 1, outside: 0 })),
  });
  const request = worker.requests.find(({ type }) => type === "preview");
  if (request?.type !== "preview") throw new Error("Missing preview request");
  const geom = { points: new Float32Array([0, 0, 12, 20, 0, 0, 0, 20, 0]) };
  worker.reply({
    type: "preview",
    id: request.id,
    settings: { printer: "Fixture", surface: "Smooth", material: "PLA", process: "0.2 mm" },
    result: {
      status: "ready",
      area: [
        [0, 0, 0],
        [80, 80, 12],
      ],
      bed: [
        [0, 0],
        [80, 0],
        [80, 80],
        [0, 80],
      ],
      bodies: [{ id: bodyId("frame"), geometry: geom }],
      occurrences: [],
    },
  });
  await waitFor(() => expect(view.bodies[0]?.geometry).toBe(geom));
  await waitFor(() => expect(fit).toHaveBeenCalledTimes(1));
  expect(view.label).toBe("3D plate");
  const original = view.bodies;

  const settingsPanel = screen.getByRole("region", { name: "Setup" });
  expect(within(settingsPanel).getByText("Fixture")).toBeDefined();
  fireEvent.keyDown(view, { key: "H", shiftKey: true });
  await page.updateComplete;
  expect(screen.queryByRole("region", { name: "Plates and parts" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Setup" })).toBeNull();
  fireEvent.keyDown(view, { key: "[" });
  await page.updateComplete;
  expect(screen.getByRole("region", { name: "Plates and parts" })).toBeDefined();
  expect(document.activeElement).toBe(screen.getByRole("searchbox"));
  fireEvent.click(button("Full"));
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Return to model"));
  fireEvent.click(button("Return to model"));
  await page.updateComplete;
  expect(document.activeElement).toBe(button("Standard"));
  expect(view.bodies).toBe(original);

  view.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail: true }));
  expect(page.hasAttribute("data-moving")).toBe(true);
  view.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail: false }));
  expect(page.hasAttribute("data-moving")).toBe(false);
  expect(fit).toHaveBeenCalledTimes(1);
  fireEvent.click(button("Plate 02"));
  await waitFor(() => expect(view.bodies).toHaveLength(0));
  expect(view.fitBounds).toBeUndefined();
  view.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail: true }));
  fireEvent.click(button("Open…"));
  await page.updateComplete;
  expect(page.hasAttribute("data-moving")).toBe(false);
});
