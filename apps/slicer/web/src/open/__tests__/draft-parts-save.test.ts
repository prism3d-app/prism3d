import { afterEach, beforeEach, expect, test } from "bun:test";
import { Blob as NativeBlob, File as NativeFile } from "node:buffer";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { IDBFactory } from "fake-indexeddb";
import { IDENTITY } from "../../../../../../shared/web/src/viewport/geometry";
import { captureDraft, personalDraftAccess } from "../../drafts/draft";
import { DraftStore } from "../../drafts/indexed-drafts";
import { restoreDraft } from "../../drafts/restore-draft";
import { draftPayload } from "../../drafts/validate-draft";
import { EDITABLE_PATH } from "../../import/editable-manifest";
import { readPlates } from "../../import/plates";
import { useGeneric } from "../../profiles/__tests__/generic";
import { EditorDocument } from "../editor-document";
import { ModelReader } from "../model-reader";
import { OpenModel } from "../open-model";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";
import { mesh, plateProject } from "./plate-project";

// IndexedDB needs platform-cloneable files, rather than Happy DOM's File.
const original = { Blob, File };
beforeEach(() => {
  Object.assign(globalThis, { Blob: NativeBlob, File: NativeFile });
});
afterEach(() => {
  Object.assign(globalThis, original);
});

const ref = { source: 0, plate: 1, index: 0 };
const selection = { distributionId: "fixture", key: "build", slots: 1 };
const editedAt = 1_780_000_000_000;
const name = "Clip.stl";
const file = () =>
  new File(
    [
      "solid A\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 5 0 0\nvertex 0 5 0\nendloop\nendfacet\nendsolid A",
    ],
    name,
  );

class Port extends EventTarget {
  readonly #worker = new WorkerSide((data) => this.dispatchEvent(new MessageEvent("message", { data })));
  postMessage(message: ToWorker) {
    void this.#worker.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

test("part exceptions alone invalidate fixed-server preparation, including after 3MF reopen", async () => {
  const model = new OpenModel(name, file(), () => new Port());
  try {
    await model.opened;
    useGeneric(model);
    const pending = model.preparePlate("plate1");
    expect(model.plans.changeDraft("plate1", ref, "walls", 0)).toBe("changed");
    expect(await pending).toEqual({ status: "unsupported" });
    expect(await model.preparePlate("plate1")).toEqual({ status: "unsupported" });
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    const reopened = new OpenModel("Saved.3mf", saved.file, () => new Port());
    try {
      await reopened.opened;
      expect(reopened.plans.draftLocal("plate1")).toEqual({ i0: { walls: 0 } });
      expect(reopened.plans.draft("plate1")).toEqual({ global: {}, plate: {} });
      expect(reopened.history.discard).toBe(false);
      expect(await reopened.preparePlate("plate1")).toEqual({ status: "unsupported" });
      expect(reopened.plans.changeDraft("plate1", ref, "walls", null)).toBe("changed");
      expect(await reopened.preparePlate("plate1")).toMatchObject({ status: "ready", encoding: "three_mf" });
      expect(reopened.stageDiscard()?.()).toBe(true);
      expect(reopened.plans.draftPart("plate1", ref)).toEqual({ walls: 0 });
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});

async function writer() {
  const messages: FromWorker[] = [];
  const worker = new WorkerSide((message) => messages.push(message));
  await worker.receive({ type: "open", file: file(), name });
  const editor = new EditorDocument(
    () => true,
    () => {},
  );
  editor.open([{ number: 1, name: null, items: 1 }], undefined, undefined, true);
  useGeneric(editor);
  async function save(document = editor.snapshot()) {
    await worker.receive({ type: "write-editable", id: 1, document, revisions: [] });
    const response = messages.pop();
    if (response?.type !== "write-editable") throw new Error("Missing write response");
    return response.result;
  }
  return { editor, save };
}

test("editable save rebinds a moved copy and its pinned sibling to separate new build items", async () => {
  const { editor, save } = await writer();
  editor.changeDraft({ plate: "plate1", scope: ref, key: "walls", value: 3 });
  const [copy] = editor.copyParts("plate1", [{ part: ref, placements: [IDENTITY] }]) ?? [];
  if (!copy) throw new Error("Missing copy");
  editor.beginTransfer("plate1", [copy])(null)?.apply();
  editor.changeDraft({ plate: "plate2", scope: copy, key: "walls", value: 6 });
  editor.command({ type: "select", plate: "plate1", selection });
  editor.command({ type: "reorder-plate", plate: "plate2", index: 0 });
  const saved = await save();
  if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
  const reopened = new OpenModel("Rebound.3mf", saved.file, () => new Port());
  try {
    await reopened.opened;
    expect(reopened.plans.draftLocal("plate2")).toEqual({ i0: { walls: 6 } });
    expect(reopened.plans.draftLocal("plate1")).toEqual({ i1: { walls: 3 } });
    expect(reopened.plans.read("plate1")).toMatchObject({ selection, overrides: { local: {} } });
    expect(reopened.plans.hasDraft("plate1")).toBe(false);
    expect(reopened.plans.hasDraft("plate2")).toBe(true);
  } finally {
    reopened.close();
  }
});

test("duplicate and unresolved draft settings block writing instead of disappearing", async () => {
  const { editor, save } = await writer();
  const snapshot = editor.snapshot();
  const [plate] = snapshot.plates;
  if (!plate) throw new Error("Missing plate");
  const entry = { ref, values: { walls: 4 } };
  for (const draftParts of [[entry, entry], [{ ...entry, ref: { ...ref, index: 2 } }], [{ ...entry, values: {} }]]) {
    const document = { ...snapshot, plates: [{ ...plate, draftParts }] };
    expect(await save(document)).toMatchObject({ status: "review", canSave: false });
  }
});

test("part fields on a Core item cannot introduce another address, invalid value or nonlocal field", async () => {
  const parts = [0, 1, 2].map((item) => ({ item, object: 7, locked: false, source: 0 }));
  const plate = { id: "plate1", name: null, locked: false, plan: null };
  const common = { version: 1, nextPlate: 2, nextCopy: 1, origins: [{ name }] };
  async function check(draftProcess: unknown) {
    const plates = [{ ...plate, parts: parts.map((part) => ({ ...part, draftProcess })) }];
    const source = await plateProject(mesh(7, ""), "", { [EDITABLE_PATH]: JSON.stringify({ ...common, plates }) });
    return readPlates(source);
  }
  expect(await check({ walls: 2 })).toMatchObject({ status: "ready" });
  for (const draftProcess of [null, {}, [], { walls: -1 }, { top: 0.5 }, { height: 0.2 }, { ref, walls: 3 }]) {
    expect(await check(draftProcess)).toEqual({ status: "damaged", at: EDITABLE_PATH });
  }
});

async function capture() {
  const runtime = new BrowserRuntime({ installed: [] });
  runtime.setSession({
    epoch: 1,
    remembered: true,
    access: { role: "user", profile: "maker", version: 1, printer_ids: [] },
  });
  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Missing device session");
  const reader = ModelReader.forRuntime(runtime);
  const model = reader.open(name, file(), () => new Port());
  try {
    await model.opened;
    useGeneric(model);
    model.plans.changeDraft("plate1", ref, "top", 0);
    const staged = await model.parts.stage("plate1", file(), new AbortController().signal);
    if (!staged.accept?.()) throw new Error("Missing addition");
    const added = (await model.items("plate1", 0))?.[1]?.ref;
    if (!added) throw new Error("Missing occurrence");
    model.plans.changeDraft("plate1", added, "walls", 4);
    const result = captureDraft(access, model, { id: "clip", stamp: "one", editedAt });
    if (result.status !== "ready") throw new Error(result.status);
    return { access, reader, added, draft: result.draft };
  } finally {
    reader.cancel();
  }
}

test("a device draft restores original and added part exceptions separately", async () => {
  const { reader, access, added, draft } = await capture();
  const store = new DraftStore(new IDBFactory(), () => editedAt);
  expect(await store.put(access, draft)).toBe("saved");
  const saved = await store.read(access, draft.info.id);
  const restored = saved && (await restoreDraft(access, saved, new AbortController().signal, () => editedAt));
  if (restored?.status !== "ready") throw new Error("Device recovery failed");
  const recovered = reader.reopen(restored.token, () => new Port());
  try {
    await recovered.opened;
    expect(recovered.plans.draftLocal("plate1")).toEqual({ "i0.p0.f0": { top: 0 } });
    expect(recovered.plans.draftPart("plate1", added)).toEqual({ walls: 4 });
    expect(recovered.stageDiscard()?.()).toBe(true);
    expect(recovered.plans.hasDraft("plate1")).toBe(false);
  } finally {
    reader.cancel();
  }
});

test("device recovery checks sparse values, unique addresses, issued copies, sources and membership", async () => {
  const { added, draft } = await capture();
  const { payload, info } = draft;
  const [plate] = payload.document.plates;
  if (!plate) throw new Error("Missing plate");
  const validate = (draftParts: unknown, membership = plate.membership) => {
    const document = { ...payload.document, plates: [{ ...plate, draftParts, membership }] };
    return draftPayload({ ...payload, document }, info);
  };
  const entry = { ref, values: { walls: 4 } };
  expect(validate([entry])).toBe(true);
  expect(validate([Object.assign(new Map(), entry)])).toBe(false);
  expect(validate([{ ...entry, ref: Object.assign(new Map(), ref) }])).toBe(false);
  expect(validate([entry], { ...plate.membership, excluded: [0] })).toBe(false);
  expect(validate([{ ...entry, ref: added }], { added: [], excluded: [] })).toBe(false);
  const repeated = { ...plate, id: "plate2", sourceNumber: null, draftParts: [{ ...entry, ref: added }] };
  const document = { ...payload.document, nextPlate: 3, plates: [plate, repeated] };
  expect(draftPayload({ ...payload, document }, info)).toBe(false);
  for (const parts of [null, [], {}, [entry, entry], [entry, undefined], [{ ...entry, volume: {} }]]) {
    expect(validate(parts)).toBe(false);
  }
  for (const values of [null, {}, new Map(), { width: NaN }, { height: 1 }, { bottom: 2.5 }, { pattern: "invalid" }]) {
    expect(validate([{ ...entry, values }])).toBe(false);
  }
  for (const bad of [
    { ...ref, plate: 2 },
    { ...ref, extra: 1 },
    { ...ref, index: -1 },
  ]) {
    expect(validate([{ ...entry, ref: bad }])).toBe(false);
  }
  for (const bad of [
    { ...added, source: 9 },
    { ...added, copy: 1 },
  ]) {
    expect(validate([{ ...entry, ref: bad }], { added: [bad], excluded: [] })).toBe(false);
  }
});
