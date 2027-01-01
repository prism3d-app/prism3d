import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob, File as NativeFile } from "node:buffer";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { type Draft, personalDraftAccess } from "../../../drafts/draft";
import { DraftStore } from "../../../drafts/indexed-drafts";
import { ModelReader } from "../../../open/model-reader";
import { type FromWorker, type ToWorker, WorkerSide } from "../../../open/worker-side";
import { element } from "../page";

if (!customElements.get("slicer-page")) customElements.define("slicer-page", element);
const original = { Blob, File, Worker, indexedDB: globalThis.indexedDB };
let runtime: BrowserRuntime;

class Reader extends EventTarget {
  readonly #worker = new WorkerSide((data: FromWorker) => this.dispatchEvent(new MessageEvent("message", { data })));
  postMessage(message: ToWorker) {
    void this.#worker.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

function browser(remembered = true, fetch?: FetchApi) {
  runtime = new BrowserRuntime({
    installed: fetch ? [{ id: "projects", apiBase: "/api/projects/" }] : [],
    ...(fetch && { fetch }),
  });
  runtime.setSession({
    epoch: 1,
    ...(remembered && { remembered: true }),
    access: { role: "user", profile: "maker", version: 1, printer_ids: null },
  });
  return runtime;
}

beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob, File: NativeFile, Worker: Reader, indexedDB: new IDBFactory() });
  browser();
});

afterEach(() => {
  document.querySelector("slicer-page")?.remove();
  runtime.openWork.end();
  runtime.setSession(null);
  Object.assign(globalThis, original);
});

const mesh = () =>
  new Blob([
    "solid test\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 5 0 0\nvertex 0 5 0\nendloop\nendfacet\nendsolid test",
  ]);
const membership = { added: [], excluded: [] };
const overlay = {
  nextPlate: 2,
  nextCopy: 1,
  plates: [
    { id: "plate1", name: "Recovered plate", sourceNumber: 1, locked: false, lockedParts: [], membership, plan: null },
  ],
} as const;

async function seed(id = "one", editedAt = Date.now(), base?: SavedRevision) {
  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Expected personal access");
  const store = new DraftStore();
  const source = base ?? mesh();
  const draft: Draft = {
    info: {
      id,
      stamp: id,
      editedAt,
      profile: access.profile,
      name: `${id}.stl`,
      version: 1,
      bytes: source instanceof Blob ? source.size : 0,
      ...(base && { base }),
    },
    payload: { source, document: overlay, sources: [] },
  };
  expect(await store.put(access, draft)).toBe("saved");
  return { draft, access, store };
}

function visit() {
  const page = new element();
  page.runtime = runtime;
  document.body.append(page);
  return page;
}

const question = () => screen.findByRole("dialog", { name: "Resume your changes?" });
const asksBeforeLeaving = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
const resume = (dialog: HTMLElement) => fireEvent.click(within(dialog).getByRole("button", { name: "Resume editing" }));
const reader = () => ModelReader.forRuntime(runtime);

test("Not now keeps both drafts; resume the chosen one and discard only that record", async () => {
  const { access, store } = await seed();
  const { draft: second } = await seed("two", Date.now() - 20);
  const page = visit();
  const dialog = await question();
  fireEvent.click(within(dialog).getByRole("button", { name: "Not now" }));
  expect(await store.list(access)).toHaveLength(2);

  page.remove();
  visit();
  const offered = await question();
  fireEvent.change(within(offered).getByRole("combobox", { name: "Draft" }), { target: { value: second.info.id } });
  expect(within(offered).getByText(second.info.name, { selector: "bdi" })).toBeDefined();
  resume(offered);
  await screen.findByText("Draft kept in this browser");
  const open = reader().current;
  expect(open?.name).toBe("two.stl");
  expect(open?.plates[0]?.name).toBe("Recovered plate");
  expect(asksBeforeLeaving()).toBe(false);
  expect(open?.stageDiscard()?.()).toBe(true);
  await waitFor(async () => expect((await store.list(access)).map(({ id }) => id)).toEqual(["one"]));
});

test("a resumed draft forks rather than replacing a different tab's newer stamp", async () => {
  const { access, store, draft } = await seed();
  visit();
  resume(await question());
  await screen.findByText("Draft kept in this browser");
  const newer = { ...draft, info: { ...draft.info, stamp: "newer" } };
  expect(await store.put(access, newer, draft.info.stamp)).toBe("saved");
  const model = reader().current;
  expect(model?.command({ type: "rename-plate", plate: "plate1", name: "This tab" })).toBe(true);
  await waitFor(async () => expect(await store.list(access)).toHaveLength(2));
  expect((await store.read(access, draft.info.id))?.info.stamp).toBe("newer");
  await screen.findByText("Draft kept in this browser");
});

test("a changed draft is not substituted after the review", async () => {
  const { access, store, draft } = await seed();
  visit();
  const dialog = await question();
  expect(await store.put(access, { ...draft, info: { ...draft.info, stamp: "newer" } }, draft.info.stamp)).toBe(
    "saved",
  );
  resume(dialog);
  await screen.findByText("That draft expired or changed in another tab.");
  expect(reader().current).toBeUndefined();
});

test("quota failure warns on closing, and Escape leaves the edited model open", async () => {
  visit();
  const storage = spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
    throw new DOMException("No more browser space", "QuotaExceededError");
  });
  try {
    const file = new File([mesh()], "Bracket.stl");
    const model = reader().open(file.name, file);
    await model.opened;
    expect(model.command({ type: "insert-plate", index: 1 })).toBe(true);
    await screen.findByText(/Not enough browser storage/);
    expect(asksBeforeLeaving()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Open…" }));
    const dialog = await screen.findByRole("dialog", { name: "Leave without keeping your changes?" });
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(reader().current).toBe(model);
    expect(model.plates).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Open…" }));
    fireEvent.click(screen.getByRole("button", { name: "Leave without keeping" }));
    expect(reader().current).toBeUndefined();
    expect(asksBeforeLeaving()).toBe(false);
  } finally {
    storage.mockRestore();
  }
});

test("an unreadable browser store doesn't block opening a file", async () => {
  const storage = spyOn(IDBFactory.prototype, "open").mockImplementation(() => {
    throw new DOMException("Storage is disabled", "SecurityError");
  });
  try {
    visit();
    await screen.findByText("Couldn’t check for drafts in this browser.");
    expect(screen.getByRole("button", { name: "From this device" })).toBeDefined();
  } finally {
    storage.mockRestore();
  }
});

const saved: SavedRevision = {
  projectId: "project",
  projectTitle: "Project",
  fileId: "file",
  revisionId: "base",
  revision: 1,
  fileName: "Clip.stl",
};

test.each(["free", "locked", "changed", "denied"] as const)(
  "Library recovery with a %s base uses only reads",
  async (state) => {
    const writes: string[] = [];
    browser(true, async (url, init) => {
      if (init.method && init.method !== "GET") writes.push(url);
      if (url.endsWith("/project/files")) {
        const revisions = [{ id: "base", file_name: "Clip.stl" }];
        if (state === "changed") revisions.push({ id: "new", file_name: "Clip.stl" });
        return Response.json({ files: [{ id: "file", revisions }] });
      }
      if (url.endsWith("/file/lock"))
        return Response.json({ holder: state === "locked" ? { held_by: "other" } : null });
      if (state === "denied") return new Response(null, { status: 403 });
      return Object.assign(new Response(), { blob: async () => mesh() });
    });
    const { access, store } = await seed("library", Date.now(), saved);
    visit();
    const dialog = await question();
    expect(within(dialog).getByText("Clip.stl")).toBeDefined();
    resume(dialog);
    if (state === "changed") await screen.findByText(/A newer Library revision exists/);
    else if (state === "denied") await screen.findByText(/Couldn’t reopen every source/);
    else if (state === "locked") {
      await screen.findByText(/Your draft was kept in this browser/);
      expect(reader().current?.history.discard).toBe(false);
    } else {
      await screen.findByRole("button", { name: "Start editing" });
      expect(reader().current?.history.discard).toBe(true);
    }
    expect(writes).toEqual([]);
    expect(await store.list(access)).toHaveLength(1);
  },
);
