import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob, File as NativeFile } from "node:buffer";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime, type FetchApi, type Session } from "@prism3d/shared/runtime";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { canEditLibrary, libraryEditing } from "../../open/library-editing";
import { currentLibraryRevision, prepareLibrarySave } from "../../open/library-save";
import { ModelReader } from "../../open/model-reader";
import { type FromWorker, type ToWorker, WorkerSide } from "../../open/worker-side";
import type { PhysicalTargetSelection } from "../../physical-target/selection";
import { useGeneric } from "../../profiles/__tests__/generic";
import { captureDraft, DRAFT_TTL, type DraftIdentity, personalDraftAccess } from "../draft";
import { DraftStore } from "../indexed-drafts";
import { restoreDraft } from "../restore-draft";
import { draftPayload } from "../validate-draft";

const start = 1_780_000_000_000;
const identity: DraftIdentity = { id: "bracket", stamp: "one", editedAt: start };
const savedTarget = { modelId: "catalog:fixture", surfaceId: "surface:retired", nozzleId: null };

// fake-indexeddb uses the platform clone, which cannot serialize Happy DOM's File and Blob classes.
const original = { Blob, File };
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob, File: NativeFile });
});
afterEach(() => {
  Object.assign(globalThis, original);
});

// Use the actual read/preview worker protocol without depending on how the test DOM clones File.
class ModelPort extends EventTarget {
  readonly #worker = new WorkerSide((data: FromWorker) => this.dispatchEvent(new MessageEvent("message", { data })));
  postMessage(message: ToWorker) {
    void this.#worker.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

function session(profile = "maker", remembered = true): Session {
  return {
    epoch: 1,
    ...(remembered && { remembered: true }),
    access: { role: "user", profile, version: 1, printer_ids: null },
  };
}

function browser(profile = "maker", fetch?: FetchApi) {
  const requests: string[] = [];
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    fetch: async (url, init) => {
      requests.push(url);
      if (fetch) return fetch(url, init);
      throw new Error("Recovery must not make a Library request for a device draft");
    },
  });
  runtime.setSession(session(profile));
  return { runtime, requests, reader: ModelReader.forRuntime(runtime) };
}

function mesh(name = "Bracket.stl") {
  return new File(
    [
      "solid Bracket\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 5 0 0\nvertex 0 5 0\nendloop\nendfacet\nendsolid Bracket",
    ],
    name,
    { type: "model/stl" },
  );
}

async function edited(target?: PhysicalTargetSelection) {
  const { runtime, reader } = browser();
  const model = reader.open("Bracket.stl", mesh(), () => new ModelPort());
  expect(await model.opened).toMatchObject({ status: "ready" });
  if (target) expect(model.setPhysicalTarget(target)).toBe(true);
  expect(model.command({ type: "insert-plate", index: 0 })).toBe(true);
  expect(model.command({ type: "rename-plate", plate: "plate2", name: "Fixture plate" })).toBe(true);
  const part = await model.parts.stage("plate2", mesh("Added.stl"), new AbortController().signal);
  expect(part.accept?.()).toBe(true);
  const [added] = (await model.items("plate2", 0)) ?? [];
  if (!added?.ref) throw new Error("Added part not available");
  expect(model.parts.setPartLock("plate2", [added.ref], true)).toBe(true);
  const selected = { distributionId: "fixture", key: "exact-engine", slots: 1 };
  expect(model.plans.select("plate2", selected)).toBe(true);
  expect(
    model.plans.configure("plate2", selected, {
      distributionId: "fixture",
      machine: {},
      process: { walls: 4 },
      filaments: [{}],
      local: {},
    }),
  ).toBe(true);
  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Expected a personal browser");
  const captured = captureDraft(access, model, identity);
  reader.cancel();
  if (captured.status !== "ready") throw new Error(JSON.stringify(captured));
  return { runtime, access, draft: captured.draft };
}

test("a fresh session restores the exact device edits and added bytes without uploading", async () => {
  const factory = new IDBFactory();
  const writer = await edited(savedTarget);
  expect(await new DraftStore(factory, () => start).put(writer.access, writer.draft)).toBe("saved");
  writer.runtime.setSession(null);
  const { runtime, requests, reader } = browser();
  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Expected personal access");
  const store = new DraftStore(factory, () => start + 1000);
  const rows = await store.list(access);
  expect(rows).toEqual([writer.draft.info]);
  const kept = await store.read(access, identity.id);
  const restored = kept && (await restoreDraft(access, kept, new AbortController().signal, () => start + 1000));
  if (restored?.status !== "ready") throw new Error("No draft to recover");
  const { token } = restored;
  expect(() => browser().reader.reopen(token, () => new ModelPort())).toThrow("Invalid Slicer snapshot");
  const opened = reader.reopen(token, () => new ModelPort());
  try {
    expect(await opened.opened).toMatchObject({ status: "ready" });
    expect(opened.plates).toMatchObject([
      { id: "plate2", name: "Fixture plate", items: 1 },
      { id: "plate1", items: 1 },
    ]);
    expect(await opened.items("plate2", 0)).toMatchObject([{ name: "Added.stl" }]);
    expect(opened.parts.lockedParts("plate2")).toHaveLength(1);
    expect(opened.plans.read("plate2")?.overrides?.process).toEqual({ walls: 4 });
    expect(opened.physicalTarget).toEqual(savedTarget);
    expect(opened.history.discard).toBe(true);
    expect(requests).toEqual([]);
  } finally {
    runtime.setSession(session("other"));
    expect(() => reader.reopen(token, () => new ModelPort())).toThrow("Invalid Slicer snapshot");
    reader.cancel();
  }
});

test("device draft recovery retains unpinned process edits and rejects malformed values in either scope", async () => {
  const { runtime, reader } = browser();
  const model = reader.open("Bracket.stl", mesh(), () => new ModelPort());
  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Expected a personal session");
  try {
    await model.opened;
    useGeneric(model);
    model.plans.changeDraft("plate1", "global", "walls", 3);
    model.plans.changeDraft("plate1", "plate", "walls", 0);
    const captured = captureDraft(access, model, identity);
    if (captured.status !== "ready") throw new Error(captured.status);
    const { info, payload } = captured.draft;
    const { document } = payload;
    const [plate] = document.plates;
    if (!plate) throw new Error("Missing plate");
    for (const draftProcess of [
      null,
      [],
      new Map(),
      { walls: Number.NaN },
      { walls: -2 },
      { unrecognized: 1 },
      { style: "Tree" },
    ]) {
      expect(draftPayload({ ...payload, document: { ...document, draftProcess } }, info)).toBe(false);
      const plates = [{ ...plate, draftProcess }];
      expect(draftPayload({ ...payload, document: { ...document, plates } }, info)).toBe(false);
    }
    const store = new DraftStore(new IDBFactory(), () => start);
    expect(await store.put(access, captured.draft)).toBe("saved");
    reader.cancel();
    const draft = await store.read(access, identity.id);
    const restored = draft && (await restoreDraft(access, draft, new AbortController().signal, () => start));
    if (restored?.status !== "ready") throw new Error("Draft did not restore");
    const recovered = reader.reopen(restored.token, () => new ModelPort());
    await recovered.opened;
    expect(recovered.plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 0 } });
    expect(recovered.printSetup).toEqual(document.printSetup);
    expect(recovered.plans.read("plate1")?.selection).toBeNull();
    expect(recovered.history.discard).toBe(true);
    expect(recovered.stageDiscard()?.()).toBe(true);
    expect(recovered.plans.hasDraft("plate1")).toBe(false);
  } finally {
    reader.cancel();
  }
});

test("expiry follows the last edit, not read time, and removes the bytes", async () => {
  const { access, draft } = await edited();
  let now = start;
  const store = new DraftStore(new IDBFactory(), () => now);
  expect(await store.put(access, draft)).toBe("saved");
  now += DRAFT_TTL - 1;
  expect(await store.read(access, identity.id)).toBeDefined();
  now++;
  expect(await store.list(access)).toEqual([]);
  now = start;
  expect(await store.read(access, identity.id)).toBeUndefined();
});

test("profile changes and shared sign-in cannot read a personal device draft", async () => {
  const { runtime, access, draft } = await edited();
  const store = new DraftStore(new IDBFactory(), () => start);
  expect(await store.put(access, draft)).toBe("saved");
  runtime.setSession(session("other"));
  const other = personalDraftAccess(runtime);
  if (!other) throw new Error("Expected second profile");
  expect(await store.list(other)).toEqual([]);
  expect(await store.read(other, identity.id)).toBeUndefined();
  expect(await store.discard(other, identity.id, identity.stamp)).toBe(false);
  expect(await restoreDraft(other, draft, new AbortController().signal, () => start)).toEqual({
    status: "unavailable",
  });
  expect(await store.put(access, draft)).toBe("stale");
  runtime.setSession(session("maker", false));
  expect(personalDraftAccess(runtime)).toBeUndefined();
});

test("capture requires a retained editor from the exact personal session", async () => {
  const { runtime, reader } = browser();
  const model = reader.open("Bracket.stl", mesh(), () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const access = personalDraftAccess(runtime);
    const other = personalDraftAccess(browser().runtime);
    if (!access || !other) throw new Error("Missing personal sessions");
    expect(captureDraft(access, model, identity)).toEqual({ status: "unavailable" });
    model.command({ type: "rename-plate", plate: "plate1", name: "Unsaved" });
    expect(captureDraft(other, model, identity)).toEqual({ status: "unavailable" });
    runtime.setSession(session("other"));
    expect(captureDraft(access, model, identity)).toEqual({ status: "unavailable" });
    const switched = personalDraftAccess(runtime);
    if (!switched) throw new Error("Missing switched session");
    expect(captureDraft(switched, model, identity)).toEqual({ status: "unavailable" });
  } finally {
    reader.cancel();
  }
});

test("writes and discard compare the reviewed stamp, keeping a newer edit", async () => {
  const { access, draft } = await edited();
  const store = new DraftStore(new IDBFactory(), () => start + 20);
  const updated = { ...draft, info: { ...draft.info, stamp: "two", editedAt: start + 10 } };
  expect(await store.put(access, draft)).toBe("saved");
  expect(await store.put(access, updated, draft.info.stamp)).toBe("saved");
  expect(await store.put(access, draft, draft.info.stamp)).toBe("stale");
  expect(await store.discard(access, draft.info.id, draft.info.stamp)).toBe(false);
  expect(await store.list(access)).toEqual([updated.info]);
  expect(await store.discard(access, updated.info.id, updated.info.stamp)).toBe(true);
  expect(await store.read(access, updated.info.id)).toBeUndefined();
});

test("a quota failure leaves the previous editable state intact", async () => {
  const { access, draft } = await edited();
  const store = new DraftStore(new IDBFactory(), () => start);
  expect(await store.put(access, draft)).toBe("saved");
  const put = IDBObjectStore.prototype.put;
  const fail = spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value, key) {
    if (this.name === "drafts") throw new DOMException("Full", "QuotaExceededError");
    return put.call(this, value, key);
  });
  try {
    if (!(draft.payload.source instanceof Blob)) throw new Error("Not a device draft");
    const changed = { ...draft.payload, source: new Blob(["x".repeat(draft.payload.source.size)]) };
    expect(await store.put(access, { payload: changed, info: { ...draft.info, stamp: "two" } }, draft.info.stamp)).toBe(
      "full",
    );
  } finally {
    fail.mockRestore();
  }
  expect(await store.list(access)).toEqual([draft.info]);
  const stored = (await store.read(access, draft.info.id))?.payload.source;
  expect(stored instanceof Blob && (await stored.text())).toBe(await mesh().text());
});

test("signing out during a write aborts it before anything is kept", async () => {
  const { access, draft, runtime } = await edited();
  const store = new DraftStore(new IDBFactory(), () => start);
  const put = IDBObjectStore.prototype.put;
  const signOut = spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const request = put.call(this, value, key);
    if (this.name === "payloads") request.addEventListener("success", () => runtime.setSession(null));
    return request;
  });
  try {
    expect(await store.put(access, draft)).toBe("stale");
  } finally {
    signOut.mockRestore();
  }
  const signedIn = personalDraftAccess(browser().runtime);
  if (!signedIn) throw new Error("Missing new session");
  expect(await store.list(signedIn)).toEqual([]);
});

test("a damaged overlay cannot displace a valid draft", async () => {
  const { access, draft } = await edited();
  const store = new DraftStore(new IDBFactory(), () => start);
  expect(await store.put(access, draft)).toBe("saved");
  const document = { ...draft.payload.document, nextPlate: 1 };
  const invalid = { info: { ...draft.info, stamp: "invalid" }, payload: { ...draft.payload, document } };
  expect(await store.put(access, invalid, draft.info.stamp)).toBe("unavailable");
  expect(await store.list(access)).toEqual([draft.info]);
});

test("a draft with a malformed target cannot replace one with no assigned target", async () => {
  const { access, draft } = await edited();
  const store = new DraftStore(new IDBFactory(), () => start);
  expect(await store.put(access, draft)).toBe("saved");
  const malformed = { ...savedTarget };
  Reflect.set(malformed, "nozzleId", 400);
  const document = { ...draft.payload.document, physicalTarget: malformed };
  const invalid = { info: { ...draft.info, stamp: "invalid" }, payload: { ...draft.payload, document } };
  expect(await store.put(access, invalid, draft.info.stamp)).toBe("unavailable");
  expect(await store.list(access)).toEqual([draft.info]);
});

test("drafts retain Global settings separately from plate overrides and refuse malformed replacements", async () => {
  const { access, draft } = await edited();
  const key = '["fixture","exact-engine",1]';
  const globalProcess = { [key]: { walls: 2, support: true, pattern: "grid" } };
  const document = { ...draft.payload.document, globalProcess };
  const payload = { ...draft.payload, document };
  const store = new DraftStore(new IDBFactory(), () => start);
  expect(await store.put(access, { info: draft.info, payload })).toBe("saved");
  const invalid = { ...document, globalProcess: { [key]: { walls: Number.NaN } } };
  const info = { ...draft.info, stamp: "invalid" };
  expect(await store.put(access, { info, payload: { ...payload, document: invalid } }, draft.info.stamp)).toBe(
    "unavailable",
  );
  const kept = await store.read(access, identity.id);
  expect(kept?.payload.document.globalProcess).toEqual(globalProcess);
  expect(kept?.payload.document.plates[0]?.plan?.settings.get(key)?.process).toEqual({ walls: 4 });
});

test("drafts accept only sparse plain Global records with canonical selections and finite scalar values", async () => {
  const { draft } = await edited();
  const valid = (globalProcess: unknown) =>
    draftPayload({ ...draft.payload, document: { ...draft.payload.document, globalProcess } }, draft.info);
  const key = '["fixture","build",1]';
  const process = { walls: 2 };
  expect(valid(Object.assign(new Map(), { [key]: process }))).toBe(false);
  for (const id of [
    "bad",
    "null",
    '["fixture","build"]',
    '["fixture","build",1,2]',
    '["fixture","build", 1]',
    '["","build",1]',
    '["fixture","",1]',
    '["fixture","build",0]',
    '["fixture","build",257]',
    '["fixture","build",1.5]',
  ]) {
    expect(valid({ [id]: process })).toBe(false);
  }
  for (const row of [null, {}, [], new Map(), new Date(0), new Uint8Array([1]), Object.create(process)]) {
    expect(valid(row)).toBe(false);
    expect(valid({ [key]: row })).toBe(false);
  }
  for (const walls of [null, undefined, Number.NaN, Infinity, {}, [], 1n]) {
    expect(valid({ [key]: { walls } })).toBe(false);
  }
});

test("Global settings allow 256 selections and one MiB of UTF-8 JSON across the whole record", async () => {
  const { draft } = await edited();
  const valid = (globalProcess: unknown) =>
    draftPayload({ ...draft.payload, document: { ...draft.payload.document, globalProcess } }, draft.info);
  const selections = Object.fromEntries(
    Array.from({ length: 256 }, (_, i) => [`["fixture","build",${i + 1}]`, { walls: i }]),
  );
  expect(valid(selections)).toBe(true);
  expect(valid({ ...selections, '["fixture","other",1]': { walls: 1 } })).toBe(false);
  const withLabel = (label: string) => ({ ...selections, '["fixture","build",1]': { label } });
  const available = 1_048_576 - JSON.stringify(withLabel("")).length;
  const label = `é${"x".repeat(available - 2)}`;
  expect(valid(withLabel(label))).toBe(true);
  expect(valid(withLabel(`${label}x`))).toBe(false);
  const shared = { label: "x".repeat(524_288) };
  expect(valid({ '["fixture","build",1]': shared, '["fixture","build",2]': shared })).toBe(false);
});

test("the persisted overlay validates profile identities, placements and complete part references", async () => {
  const { draft } = await edited();
  const [plate, second] = draft.payload.document.plates;
  const ref = plate?.membership.added[0];
  const [configured] = plate?.plan?.settings ?? [];
  if (!plate?.plan || !ref || !configured || !second) throw new Error("Missing edited plate");
  const [key, profile] = configured;
  const membership = {
    ...plate.membership,
    placements: [
      {
        part: ref,
        transform: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
          [3, 0, 0],
        ],
      },
    ],
  };
  const valid = {
    ...plate,
    plan: {
      ...plate.plan,
      settings: new Map([[key, { ...profile, local: [{ ref, values: { walls: 2 }, volume: { part: 0, first: 0 } }] }]]),
    },
    membership,
  };
  const validate = (row: unknown, sibling: unknown = second) =>
    draftPayload({ ...draft.payload, document: { ...draft.payload.document, plates: [row, sibling] } }, draft.info);
  expect(validate(valid)).toBe(true);
  expect(validate({ ...valid, plan: { ...valid.plan, settings: new Map([["not JSON", profile]]) } })).toBe(false);
  expect(
    validate({
      ...valid,
      plan: { ...valid.plan, settings: new Map([[key, { ...profile, distributionId: "other" }]]) },
    }),
  ).toBe(false);
  expect(validate({ ...valid, membership: { ...membership, added: [{ ...ref, source: 333 }] } })).toBe(false);
  expect(validate(valid, valid)).toBe(false);
});

test("later edits recover against the revision actually saved, with the saved overlay as discard baseline", async () => {
  const saved: SavedRevision = {
    projectId: "test",
    projectTitle: "Test project",
    fileId: "file",
    revisionId: "saved",
    revision: 1,
    fileName: "Bracket.3mf",
  };
  const { runtime, reader } = browser("maker", async (url, init) => {
    if (url.endsWith("/test/files")) {
      return Response.json({ files: [{ id: "file", revisions: [{ id: "saved", file_name: "Bracket.3mf" }] }] });
    }
    if (url.endsWith("/file/lock")) return Response.json({ holder: null });
    if (/\/lock\/[^/]+$/.test(url) && ["PUT", "DELETE"].includes(init?.method ?? "")) return new Response();
    throw new Error(`Unexpected recovery request ${url}`);
  });
  const model = reader.open("Bracket.stl", mesh(), () => new ModelPort());
  await model.opened;
  expect(model.setPhysicalTarget(savedTarget)).toBe(true);
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Saved name" })).toBe(true);
  const review = await prepareLibrarySave(model, runtime);
  if (review.status !== "ready") throw new Error(`Not ready to save: ${review.status}`);
  const bytes = await review.give();
  if (!bytes) throw new Error("No bytes were reviewed");
  const laterTarget = { modelId: "catalog:later-fixture", surfaceId: null, nozzleId: "nozzle:retired" };
  expect(model.setPhysicalTarget(laterTarget)).toBe(true);
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Later name" })).toBe(true);
  expect(review.accept(saved, bytes)).toBe(true);

  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Expected personal access");
  const captured = captureDraft(access, model, identity);
  if (captured.status !== "ready") throw new Error(`Could not keep: ${captured.status}`);
  const store = new DraftStore(new IDBFactory(), () => start);
  expect(await store.put(access, captured.draft)).toBe("saved");
  reader.cancel();
  const draft = await store.read(access, identity.id);
  const opened = draft && (await restoreDraft(access, draft, new AbortController().signal, () => start));
  if (opened?.status !== "ready") throw new Error("Draft did not restore");
  const recovered = reader.reopen(opened.token, () => new ModelPort());
  try {
    expect(await recovered.opened).toMatchObject({ status: "ready" });
    expect(recovered.plates[0]?.name).toBe("Later name");
    expect(recovered.physicalTarget).toEqual(laterTarget);
    expect(currentLibraryRevision(recovered, runtime)).toEqual(saved);
    expect(canEditLibrary(recovered)).toBe(false);
    expect(recovered.setPhysicalTarget(null)).toBe(false);
    expect(recovered.physicalTarget).toEqual(laterTarget);
    expect(await libraryEditing(recovered)?.confirm()).toBeDefined();
    expect(canEditLibrary(recovered)).toBe(true);
    expect(recovered.stageDiscard()?.()).toBe(true);
    expect(recovered.plates[0]?.name).toBe("Saved name");
    expect(recovered.physicalTarget).toEqual(savedTarget);
    expect(recovered.history.discard).toBe(false);
  } finally {
    reader.cancel();
  }
});
