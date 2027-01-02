import { expect, test } from "bun:test";
import { Archive, writeArchive } from "@prism3d/shared/archive";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { readThreeMf } from "@prism3d/shared/three-mf";
import type { Transform } from "@prism3d/shared/viewport";
import { EDITABLE_KEY, EDITABLE_PATH } from "../../import/editable-manifest";
import { readPlates } from "../../import/plates";
import { a1, useGeneric } from "../../profiles/__tests__/generic";
import catalog from "../../profiles/defaults.json";
import { reviewDraft } from "../../settings/draft-process";
import { EditorDocument, type EditorPlateId } from "../editor-document";
import { OpenModel } from "../open-model";
import type { Overrides } from "../plate-input";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";

const modelPath = "3D/Plate.model";
const profilePath = "Metadata/project_settings.config";
const text = new TextEncoder();
const transform = (x: number): Transform => [
  [-1, 0, 0],
  [0, 2, 0],
  [0, 0, 1],
  [x, 0, 0],
];
const revision = { projectId: "p1", fileId: "f2", revisionId: "r3" };
const original = { source: 0, plate: 1, index: 0 };
const profile = '{"layer_height":"0.2","printable_area":["0x0","100x0","100x100","0x100"]}';
const license = 'CC0-1.0: "permission" & printed <terms>\twith\nline breaks and an apostrophe\'';
const triangle = `<object id="7" name="Square &amp; leg"><mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
  </vertices><triangles><triangle v1="0" v2="1" v3="2" paint_color="4"/></triangles></mesh></object>`;
const copied =
  '<object id="8" name="Assembly"><components><component objectid="7"/><component objectid="7" transform="1 0 0 0 1 0 0 0 1 2 0 0"/></components></object>';
const member = (item: number, copy = 0) =>
  `<model_instance><metadata key="object_id" value="${item}"/><metadata key="instance_id" value="${copy}"/></model_instance>`;
const plate = (number: number, parts: string) => `<plate><metadata key="plater_id" value="${number}"/>${parts}</plate>`;
const multi = `<metadata name="Designer">Ada &amp; Team</metadata><metadata name="LicenseTerms">CC0-1.0: "permission" &amp; printed &lt;terms&gt;&#9;with&#10;line breaks and an apostrophe'</metadata>
  <resources>${triangle}${copied}</resources><build><item objectid="8"/><item objectid="7" printable="0"
  transform="1 0 0 0 1 0 0 0 1 121 3 0"/></build>`;

function packageOf(model: string, extra: Record<string, string> = {}) {
  return writeArchive(
    new Map(
      Object.entries({
        "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
        "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${modelPath}"/></Relationships>`,
        [modelPath]: `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">${model}</model>`,
        ...extra,
      }).map(([key, value]) => [key, text.encode(value)]),
    ),
  );
}

function input() {
  return packageOf(multi, {
    [profilePath]: profile,
    "Metadata/model_settings.config": `<config>${plate(1, member(8))}${plate(2, member(7))}</config>`,
  });
}

function stl(faces = 1, header = "", attributes = 0) {
  const buffer = new ArrayBuffer(84 + 50 * faces);
  const view = new DataView(buffer);
  new Uint8Array(buffer).set(text.encode(header));
  view.setUint32(80, faces, true);
  for (let i = 0; i < faces; i++) {
    view.setFloat32(108 + 50 * i, 1, true);
    view.setFloat32(124 + 50 * i, 1, true);
    view.setUint16(132 + 50 * i, attributes, true);
  }
  return new File([buffer], "Bracket.stl");
}

async function side(file: Blob, name = "model.3mf") {
  let reply: FromWorker | undefined;
  const worker = new WorkerSide((message) => {
    reply = message;
  });
  const send = async (message: ToWorker) => {
    await worker.receive(message);
    if (!reply) throw new Error(`No answer for ${message.type}`);
    return reply;
  };
  const opened = await send({ type: "open", name, file });
  if (opened.type !== "opened" || opened.result.status !== "ready") throw new Error(JSON.stringify(opened));
  const editor = new EditorDocument(
    () => true,
    () => {},
  );
  editor.open(opened.result.plates, undefined, opened.result.document, opened.result.format !== "3mf");
  return { send, editor };
}

class ModelPort extends EventTarget {
  readonly #worker = new WorkerSide((data) => this.dispatchEvent(new MessageEvent("message", { data })));
  postMessage(message: ToWorker) {
    void this.#worker.receive(message).catch(() => this.dispatchEvent(new Event("error")));
  }
  terminate() {}
}

const selection = { distributionId: "app-orca", key: "test", slots: 2 };
const overrides = {
  distributionId: selection.distributionId,
  machine: { nozzle: 0.4 },
  process: { height: "0.25" },
  filaments: [{}, { temp: 230 }],
  local: {},
};
const edits = { materials: [0, 1], layerHeights: [{ z: 0, height: 0.3 }] };

function configure(editor: EditorDocument, plate: EditorPlateId, overrides: Overrides) {
  expect(editor.command({ type: "configure", plate, selection, overrides })).toBe(true);
}

async function edit({ send, editor }: Awaited<ReturnType<typeof side>>) {
  expect(editor.command({ type: "insert-plate", index: 0 })).toBe(true);
  expect(editor.command({ type: "insert-plate", index: 1 })).toBe(true);
  expect(editor.command({ type: "rename-plate", plate: "plate4", name: "Empty & ready" })).toBe(true);
  const [copy] = editor.copyParts("plate1", [{ part: original, placements: [transform(12)] }]) ?? [];
  if (!copy) throw new Error("Missing copy");
  expect(editor.setPartLock("plate1", [copy], true)).toBe(true);
  expect(editor.beginMove("plate1", copy)("plate3")?.apply()).toBe("plate3");
  expect(editor.command({ type: "rename-plate", plate: "plate3", name: "Moved & copied" })).toBe(true);
  expect(editor.command({ type: "set-plate-lock", plate: "plate3", locked: true })).toBe(true);
  expect(editor.command({ type: "select", plate: "plate3", selection })).toBe(true);
  expect(editor.command({ type: "edit", plate: "plate3", edits })).toBe(true);
  expect(editor.command({ type: "configure", plate: "plate3", selection, overrides })).toBe(true);
  const staged = await send({ type: "load-parts", id: 10, source: 1, name: "Bracket.stl", file: stl() });
  if (staged.type !== "load-parts" || staged.result.status !== "ready") throw new Error(JSON.stringify(staged));
  expect(editor.editParts({ type: "add-parts", to: "plate3", parts: staged.result.parts })).toBe(true);
  expect(editor.command({ type: "reorder-plate", plate: "plate2", index: 1 })).toBe(true);
}

async function compatibleCore(reopenedFile: Blob) {
  const parsed = await readPlates(reopenedFile);
  if (parsed.status !== "ready") throw new Error(JSON.stringify(parsed));
  expect(parsed.settings.get("layer_height")).toBe("0.2");
  expect(parsed.paint.size).toBe(1);
  expect(parsed.editable?.origins).toEqual([
    {
      name: "model.3mf",
      revision,
      credit: [
        ["Designer", "Ada & Team"],
        ["LicenseTerms", license],
      ],
    },
    { name: "Bracket.stl" },
  ]);
  const cargo = await Archive.open(reopenedFile, { entries: 10, bytes: 1024 * 1024 });
  const ordinary = new Map<string, Uint8Array>();
  for (const path of cargo.paths) if (path !== EDITABLE_PATH) ordinary.set(path, await cargo.read(path));
  const core = await readThreeMf(await writeArchive(ordinary));
  expect(core).toMatchObject({
    status: "ready",
    items: [{ printable: true }, { printable: true }, { printable: false }, { printable: true }],
  });
  return parsed;
}

async function save({ send, editor }: Awaited<ReturnType<typeof side>>) {
  const request = { type: "write-editable", id: 12, document: editor.snapshot(), revisions: [[0, revision]] } as const;
  const written = await send(request);
  if (written.type !== "write-editable" || written.result.status !== "ready") throw new Error(JSON.stringify(written));
  return written.result.file;
}

test("serializes the edited document through the worker and reopens all plates, copies, locks and inert settings", async () => {
  const file = await input();
  const bytes = await file.arrayBuffer();
  const worker = await side(file);
  await edit(worker);
  const reopenedFile = await save(worker);
  expect(reopenedFile.type).toBe("model/3mf");
  expect(await file.arrayBuffer()).toEqual(bytes);
  expect(await (await save(worker)).arrayBuffer()).toEqual(await reopenedFile.arrayBuffer());
  const parsed = await compatibleCore(reopenedFile);
  const model = new OpenModel("saved.3mf", reopenedFile, () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready", document: { nextPlate: 5, nextCopy: 2 } });
    expect(model.plates.map(({ id, name, locked, items }) => ({ id, name, locked, items }))).toEqual([
      { id: "plate3", name: "Moved & copied", locked: true, items: 2 },
      { id: "plate2", name: null, locked: false, items: 1 },
      { id: "plate4", name: "Empty & ready", locked: false, items: 0 },
      { id: "plate1", name: null, locked: false, items: 1 },
    ]);
    expect(model.history).toEqual({ discard: false, redo: false, undo: false });
    expect(model.parts.lockedParts("plate3")).toEqual([{ source: 0, plate: 1, index: 0 }]);
    const preview = await model.preview("plate3");
    if (preview?.result.status !== "ready") throw new Error("Missing preview");
    expect(preview.result.bodies.map(({ transform }) => transform)).toEqual([
      transform(12),
      transform(10),
      [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
        [0, 0, 0],
      ],
    ]);
    expect(await model.items("plate3", 0)).toMatchObject([{ name: "Assembly (copy 1)" }, { name: "Bracket.stl" }]);
    const plan = parsed.editable?.plates[0]?.plan;
    expect(plan).toEqual({
      selection,
      edits,
      settings: new Map([[JSON.stringify(["app-orca", "test", 2]), { ...overrides, local: [] }]]),
    });
    expect(model.command({ type: "insert-plate", index: 1 })).toBe(true);
    expect(model.plates[1]?.id).toBe("plate5");
    expect(model.stageDiscard()?.()).toBe(true);
    expect(model.parts.lockedParts("plate3")).toHaveLength(1);
    const restored = new EditorDocument(
      () => true,
      () => {},
    );
    const result = await model.opened;
    if (result?.status !== "ready" || !("document" in result)) throw new Error("Missing saved baseline");
    restored.open(result.plates, structuredClone(result.document), result.document);
    expect(restored.hasChanges).toBe(false);
    const rewritten = await model.writeEditable();
    if (rewritten.status !== "ready") throw new Error(JSON.stringify(rewritten));
    const resaved = await readPlates(rewritten.file);
    expect(resaved).toMatchObject({
      status: "ready",
      editable: { origins: [{ name: "saved.3mf" }, ...(parsed.editable?.origins ?? [])] },
    });
  } finally {
    model.close();
  }
});

test("saving a plain mesh doesn't make the reopened file unsliceable", async () => {
  const file = await save(await side(stl(), "Bracket.stl"));
  const { send } = await side(file);
  expect(await send({ type: "prepare-plate", id: 1, plate: 1 })).toMatchObject({
    type: "prepare-plate",
    result: { status: "ready", encoding: "three_mf" },
  });
  expect(
    await send({
      type: "snapshot",
      id: 2,
      plate: 1,
      editorPlate: "plate1",
      plan: {
        edits: { materials: [0], layerHeights: [] },
        local: [],
        limits: { features: [], tools: 1, maxInputBytes: 36 },
      },
    }),
  ).toMatchObject({
    type: "snapshot",
    result: { meshes: new Map([["mesh0", expect.any(Uint8Array)]]) },
  });
});

test("the editable archive restores Global process values by exact selection without creating a plate plan", async () => {
  const { send, editor } = await side(stl(), "Bracket.stl");
  const globalProcess = {
    '["fixture","build",1]': { walls: 3, support: false, pattern: "grid" },
    '["fixture","build",2]': { walls: 0 },
    '["fixture","retired",1]': { walls: 4 },
  };
  const document = { ...editor.snapshot(), globalProcess };
  const written = await send({ type: "write-editable", id: 1, document, revisions: [] });
  if (written.type !== "write-editable" || written.result.status !== "ready") throw new Error(JSON.stringify(written));
  const file = written.result.file;
  expect(await readPlates(file)).toMatchObject({
    status: "ready",
    isSlicerProject: false,
    editable: { globalProcess, plates: [{ plan: null }] },
  });
  expect(await send({ type: "open", name: "Saved.3mf", file })).toMatchObject({
    type: "opened",
    result: { status: "ready", document: { globalProcess, plates: [{ plan: null }] } },
  });
});

test("editable save and reopen keep draft scopes and original profile bytes separate from native pins", async () => {
  const model = new OpenModel("Original.3mf", await input(), () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    useGeneric(model);
    model.plans.changeDraft("plate1", "global", "walls", 3);
    model.plans.changeDraft("plate1", "plate", "walls", 0);
    model.plans.changeDraft("plate2", "plate", "walls", 4);
    model.plans.select("plate2", selection);
    model.command({ type: "reorder-plate", plate: "plate2", index: 0 });
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    const parsed = await readPlates(saved.file);
    if (parsed.status !== "ready") throw new Error(JSON.stringify(parsed));
    expect(parsed.source.metadata.get(profilePath.toLowerCase())?.bytes).toEqual(text.encode(profile));
    expect(parsed.editable?.plates.map(({ plan }) => plan?.selection ?? null)).toEqual([selection, null]);
    expect(parsed.editable).not.toHaveProperty("globalProcess");
    const reopened = new OpenModel("Saved.3mf", saved.file, () => new ModelPort());
    try {
      expect(await reopened.opened).toMatchObject({ status: "ready" });
      expect(reopened.history).toEqual({ discard: false, undo: false, redo: false });
      expect(reopened.plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 0 } });
      expect(reopened.plans.draft("plate2")).toEqual({ global: { walls: 3 }, plate: { walls: 4 } });
      expect(reopened.plans.hasDraft("plate2")).toBe(false);
      expect(reopened.plans.process("plate2")).toEqual({ global: {}, plate: {} });
      expect(reopened.plans.read("plate1")?.selection).toBeNull();
      expect(reopened.physicalTarget).toEqual(a1);
      expect(reopened.printSetup).toEqual(model.printSetup);
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});

test("editable reopen uses the embedded approved default even when the new catalog drops that printer", async () => {
  const model = new OpenModel("Original.3mf", await input(), () => new ModelPort());
  const rows = catalog.defaults;
  try {
    await model.opened;
    useGeneric(model);
    model.plans.changeDraft("plate1", "global", "walls", 3);
    model.plans.changeDraft("plate1", "plate", "walls", 5);
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(saved.status);
    catalog.defaults = rows.filter((row) => row.printerId !== "bambu-a1");
    const reopened = new OpenModel("Saved.3mf", saved.file, () => new ModelPort());
    try {
      await reopened.opened;
      const query = { site: { scope: "process" }, field: { native: "walls" } } as const;
      const read = (id: EditorPlateId) => reviewDraft(reopened, id)?.plate.resolve(query);
      expect(read("plate1")).toMatchObject({ effective: { source: "plate", value: { value: 5 } } });
      expect(read("plate2")).toMatchObject({ effective: { source: "global", value: { value: 3 } } });
      reopened.plans.changeDraft("plate1", "plate", "walls", null);
      expect(read("plate1")).toMatchObject({ effective: { source: "global", value: { value: 3 } } });
      reopened.plans.changeDraft("plate1", "global", "walls", null);
      expect(read("plate1")).toMatchObject({ effective: { source: "profile", value: { value: 2 } } });
    } finally {
      reopened.close();
    }
  } finally {
    catalog.defaults = rows;
    model.close();
  }
});

test("fixed server preparation refuses draft edits, including after reopen, until both scopes reset", async () => {
  const model = new OpenModel("Bracket.stl", stl(), () => new ModelPort());
  try {
    await model.opened;
    useGeneric(model);
    const preparing = model.preparePlate("plate1");
    model.plans.changeDraft("plate1", "global", "walls", 3);
    expect(await preparing).toEqual({ status: "unsupported" });
    expect(await model.preparePlate("plate1")).toEqual({ status: "unsupported" });
    model.plans.changeDraft("plate1", "plate", "walls", 4);
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    const reopened = new OpenModel("Saved.3mf", saved.file, () => new ModelPort());
    try {
      await reopened.opened;
      reopened.plans.changeDraft("plate1", "global", "walls", null);
      expect(await reopened.preparePlate("plate1")).toEqual({ status: "unsupported" });
      reopened.plans.changeDraft("plate1", "plate", "walls", null);
      expect(await reopened.preparePlate("plate1")).toMatchObject({ status: "ready", encoding: "three_mf" });
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});

test("the editable archive round-trips a manual target without manufacturing a native profile", async () => {
  const target = { modelId: "catalog:retired-model", surfaceId: null, nozzleId: "nozzle:retired" };
  const model = new OpenModel("Bracket.stl", stl(), () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    expect(model.setPhysicalTarget(target)).toBe(true);
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    const parsed = await readPlates(saved.file);
    if (parsed.status !== "ready" || !parsed.editable) throw new Error(JSON.stringify(parsed));
    expect(parsed.isSlicerProject).toBe(false);
    expect(parsed.editable.physicalTarget).toEqual(target);
    expect(parsed.editable.plates.map(({ plan }) => plan)).toEqual([null]);
    const reopened = new OpenModel("Saved.3mf", saved.file, () => new ModelPort());
    try {
      expect(await reopened.opened).toMatchObject({ status: "ready" });
      expect(reopened.physicalTarget).toEqual(target);
      expect(reopened.history).toEqual({ discard: false, undo: false, redo: false });
      expect(reopened.setPhysicalTarget(null)).toBe(true);
      const cleared = await reopened.writeEditable();
      if (cleared.status !== "ready") throw new Error(JSON.stringify(cleared));
      const parsed = await readPlates(cleared.file);
      if (parsed.status !== "ready" || !parsed.editable) throw new Error(JSON.stringify(parsed));
      expect(Object.hasOwn(parsed.editable, "physicalTarget")).toBe(false);
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});

test("all-empty output stays editable, without adding a dummy mesh", async () => {
  const model = new OpenModel("Bracket.stl", stl(), () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const [item] = (await model.items("plate1", 0)) ?? [];
    if (!item?.ref) throw new Error("Missing STL");
    expect(model.parts.edit({ type: "remove-part", from: "plate1", part: item.ref })).toBe(true);
    const saved = await model.writeEditable();
    if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
    expect(await readPlates(saved.file)).toMatchObject({
      status: "ready",
      source: { items: [] },
      plates: [{ items: [] }],
    });
    expect(await readThreeMf(saved.file)).toMatchObject({ status: "damaged" });
  } finally {
    model.close();
  }
});

test("refuses unknown data deterministically without returning an archive", async () => {
  const raw = `<resources>${triangle.replace('name="Square &amp; leg"', 'name="Square" partnumber="Private"')}</resources><build><item objectid="7"/></build>`;
  const file = await packageOf(raw, {
    "Metadata/unknown.bin": "opaque",
    "Metadata/plate_1.gcode": "G1 X3",
  });
  const { send, editor } = await side(file);
  const request = { type: "write-editable", id: 1, document: editor.snapshot(), revisions: [] } as const;
  const result = await send(request);
  expect(result).toEqual({
    type: "write-editable",
    id: 1,
    result: {
      status: "review",
      canSave: false,
      losses: [
        { source: "model.3mf", path: modelPath, detail: "object:partnumber" },
        { source: "model.3mf", path: "Metadata/plate_1.gcode", detail: "Previously sliced toolpath" },
        { source: "model.3mf", path: "Metadata/unknown.bin", detail: "package entry" },
      ],
    },
  });
  if (result.type !== "write-editable" || result.result.status !== "review") throw new Error(JSON.stringify(result));
  expect(await send({ ...request, approved: result.result.losses })).toEqual(result);
});

test("only an explicit, fully bound and supported manifest can change imported plate identity", async () => {
  const model = `<resources>${triangle}</resources><build><item objectid="7"/></build>`;
  const one = {
    id: "plate1",
    name: null,
    locked: false,
    plan: null,
    parts: [{ item: 0, object: 7, source: 0, locked: false }],
  };
  const registry = { version: 1, nextPlate: 2, nextCopy: 1, origins: [{ name: "box.stl" }] };
  async function check(state: unknown) {
    return readPlates(await packageOf(model, { [EDITABLE_PATH]: JSON.stringify(state) }));
  }
  for (const plates of [
    [],
    [one, one],
    [{ ...one, parts: [] }],
    [{ ...one, id: "plate2" }],
    [{ ...one, parts: [{ item: 0, object: 7, source: 1, locked: false }] }],
    [{ ...one, parts: [{ item: 0, object: 8, source: 0, locked: false }] }],
    [{ ...one, plan: { selection: {} } }],
  ]) {
    expect(await check({ ...registry, plates })).toEqual({ status: "damaged", at: EDITABLE_PATH });
  }
  expect(await check({ ...registry, version: 2, plates: [one] })).toMatchObject({ status: "damaged" });
  for (const draftProcess of [null, [], { walls: -1 }, { walls: 3.5 }, { unrecognized: 2 }, { style: "Tree" }]) {
    const damaged = { status: "damaged", at: EDITABLE_PATH } as const;
    expect(await check({ ...registry, plates: [one], draftProcess })).toEqual(damaged);
    expect(await check({ ...registry, plates: [{ ...one, draftProcess }] })).toEqual(damaged);
  }
  for (const globalProcess of [
    { '["engine", "build",1]': { walls: 3 } },
    { '["engine","build",1]': {} },
    { '["engine","build",1]': { walls: [3] } },
  ]) {
    expect(await check({ ...registry, plates: [one], globalProcess })).toEqual({
      status: "damaged",
      at: EDITABLE_PATH,
    });
  }
  for (const physicalTarget of [
    null,
    { modelId: "", surfaceId: null, nozzleId: null },
    { modelId: "printer", surfaceId: null },
    { modelId: "printer", surfaceId: 0, nozzleId: null },
    { modelId: "printer", surfaceId: null, nozzleId: null, distributionId: "engine" },
  ]) {
    expect(await check({ ...registry, plates: [one], physicalTarget })).toEqual({
      status: "damaged",
      at: EDITABLE_PATH,
    });
  }
  const wrongPart = { ...overrides, local: { i1: { walls: 3 } } };
  const foreignPlan = { selection, edits, settings: [[JSON.stringify(["app-orca", "test", 2]), wrongPart]] };
  expect(await check({ ...registry, plates: [{ ...one, plan: foreignPlan }] })).toMatchObject({ status: "damaged" });
  for (const key of ["not a selection", '["engine","build",0]', JSON.stringify(["different", "test", 2])]) {
    const plan = { selection, edits, settings: [[key, overrides]] };
    expect(await check({ ...registry, plates: [{ ...one, plan }] })).toMatchObject({ status: "damaged" });
  }
  expect(await check({ ...registry, plates: [one], origins: [{ name: "x".repeat(4 * 1024 * 1024) }] })).toMatchObject({
    status: "too-large",
    limit: "metadata",
  });
  expect(EDITABLE_KEY).toBe(EDITABLE_PATH.toLowerCase());
});

test("a stale or cancelled write does not expose the payload from the in-flight worker", async () => {
  for (const action of ["edit", "cancel", "close"] as const) {
    const model = new OpenModel("Bracket.stl", stl(), () => new ModelPort());
    try {
      expect(await model.opened).toMatchObject({ status: "ready" });
      const cancel = new AbortController();
      const pending = model.writeEditable(cancel.signal);
      if (action === "edit")
        expect(model.command({ type: "rename-plate", plate: "plate1", name: "Changed" })).toBe(true);
      if (action === "cancel") cancel.abort();
      if (action === "close") model.close();
      expect(await pending).toEqual({ status: action === "cancel" ? "cancelled" : "stale" });
    } finally {
      model.close();
    }
  }
});

test("an oversized editor document is refused before serialization", async () => {
  const { editor, send } = await side(stl(), "Bracket.stl");
  for (let i = 0; i < 256; i++) editor.command({ type: "insert-plate", index: 0 });
  expect(await send({ type: "write-editable", id: 1, document: editor.snapshot(), revisions: [] })).toEqual({
    type: "write-editable",
    id: 1,
    result: { status: "too-large" },
  });
});

test("the exact authorized Library revision is recorded without refetching the original", async () => {
  const calls: string[] = [];
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    fetch: async (path, { method }) => {
      if (!method || method === "GET") calls.push(path);
      return new Response(stl());
    },
  });
  const session = { epoch: 1, access: { role: "user", profile: "maker", version: 2, printer_ids: null } } as const;
  runtime.setSession(session);
  const saved = { ...revision, projectTitle: "Fixture", revision: 3, fileName: "Exact.stl" };
  const model = new OpenModel("Exact.stl", { runtime, session, saved }, () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const written = await model.writeEditable();
    if (written.status !== "ready") throw new Error(JSON.stringify(written));
    expect(await readPlates(written.file)).toMatchObject({
      status: "ready",
      editable: { origins: [{ name: "Exact.stl", revision }] },
    });
    expect(calls).toEqual(["/api/projects/library/p1/revisions/r3/original"]);
    const pending = model.writeEditable();
    runtime.setSession(null);
    expect(await pending).toEqual({ status: "stale" });
  } finally {
    model.close();
  }
});

test("keeps namespaced paint and refuses unsafe XML or relationships before publishing a document", async () => {
  const marked = triangle.replace(
    'paint_color="4"',
    'xmlns:s="http://schemas.slic3r.org/3mf/2017/06" s:mmu_segmentation="4"',
  );
  const file = await packageOf(
    `<metadata xmlns:p="http://schemas.slic3r.org/3mf/2017/06" name="p:MmPaintingVersion">2</metadata>
    <resources>${marked}</resources><build><item objectid="7"/></build>`,
  );
  const saved = await save(await side(file));
  const reopened = await readPlates(saved);
  if (reopened.status !== "ready") throw new Error(JSON.stringify(reopened));
  const attributes = reopened.source.items[0]?.parts[0]?.mesh.attributes;
  expect([...(attributes?.values() ?? [])].map((column) => [column.name, [...column]])).toEqual([
    ["slic3r:mmu_segmentation", [[0, "4"]]],
  ]);
  expect(
    reopened.source.documents
      .get(reopened.source.model)
      ?.metadata.get("{http://schemas.slic3r.org/3mf/2017/06}MmPaintingVersion"),
  ).toBe("2");
  const unsafe = await packageOf("<!DOCTYPE model SYSTEM 'https://invalid.example/model.dtd'>");
  expect(await readPlates(unsafe)).toMatchObject({ status: "unsafe" });
  const model = `<resources>${triangle}</resources><build><item objectid="7"/></build>`;
  const untrusted = '{"version":1,"plates":';
  expect(await readPlates(await packageOf(model, { [EDITABLE_PATH]: untrusted }))).toEqual({
    status: "damaged",
    at: EDITABLE_PATH,
  });
});

test("a valid source with unplaced definitions, extra relationships and nested groups requires review", async () => {
  const nested = '<object id="9"><components><component objectid="8"/></components></object>';
  const unrelated = triangle.replace('id="7"', 'id="11"');
  const file = await packageOf(
    `<resources>${triangle}${copied}${nested}${unrelated}</resources><build><item objectid="9"/></build>`,
    {
      "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${modelPath}"/>
      <Relationship Id="note" Type="urn:fixture" Target="/${modelPath}"/>
      </Relationships>`,
    },
  );
  const { send, editor } = await side(file);
  const reply = await send({ type: "write-editable", id: 1, document: editor.snapshot(), revisions: [] });
  expect(reply).toMatchObject({
    result: {
      status: "review",
      losses: [
        { detail: "Nested component group 9" },
        { detail: "Unplaced object 11" },
        { detail: "Additional relationship: urn:fixture" },
      ],
    },
  });
});

test("unsupported profile XML and unknown face data are reported, not stripped", async () => {
  const marked = triangle.replace('paint_color="4"', 'unknown_faces="4"');
  const model = `<metadata name="PrivateTag">fixture</metadata><resources>${marked}</resources><build><item objectid="7"/></build>`;
  const table = `<config>${plate(1, member(7))}Opaque source text</config>`;
  const { send, editor } = await side(await packageOf(model, { "Metadata/model_settings.config": table }));
  const reply = await send({ type: "write-editable", id: 1, document: editor.snapshot(), revisions: [] });
  expect(reply).toMatchObject({
    result: {
      status: "review",
      losses: expect.arrayContaining([
        { source: "model.3mf", path: modelPath, detail: "triangle:unknown_faces" },
        { source: "model.3mf", path: modelPath, detail: "metadata:PrivateTag" },
        { source: "model.3mf", path: "Metadata/model_settings.config", detail: "additional layout text" },
      ]),
    },
  });
});

test("object and leaf settings follow moved copies through plate deletion, reorder, and save", async () => {
  const worker = await side(
    await packageOf(multi.replace('paint_color="4"', "").replace('printable="0"', 'printable="1"'), {
      [profilePath]: profile,
      "Metadata/model_settings.config": `<config>${plate(1, member(8))}${plate(2, member(7))}</config>`,
    }),
  );
  const { editor } = worker;
  for (const id of ["plate1", "plate2"] as const)
    expect(editor.command({ type: "select", plate: id, selection })).toBe(true);
  expect(editor.command({ type: "edit", plate: "plate2", edits })).toBe(true);
  configure(editor, "plate1", {
    ...overrides,
    process: { irrelevant: 42 },
    local: { i0: { walls: 3 }, "i0.p1.f0": { walls: 5 } },
  });
  configure(editor, "plate2", { ...overrides, local: { i1: { walls: 7 } } });
  const [copy, discarded] =
    editor.copyParts("plate1", [{ part: original, placements: [transform(12), transform(20)] }]) ?? [];
  if (!copy || !discarded) throw new Error("Missing copies");
  expect(editor.editParts({ type: "remove-part", from: "plate1", part: discarded })).toBe(true);
  expect(editor.beginMove("plate1", original)("plate2")?.apply()).toBe("plate2");
  expect(editor.beginMove("plate1", copy)("plate2")?.apply()).toBe("plate2");
  const changed = { ...overrides, process: { height: "0.3" } };
  configure(editor, "plate2", { ...changed, local: { i1: { walls: 7 } } });
  expect(editor.command({ type: "remove-plate", plate: "plate1" })).toBe(true);
  expect(editor.command({ type: "undo" })).toBe(true);
  expect(editor.command({ type: "redo" })).toBe(true);
  expect(editor.command({ type: "insert-plate", index: 0 })).toBe(true);
  expect(editor.command({ type: "reorder-plate", plate: "plate2", index: 0 })).toBe(true);
  const file = await save(worker);
  const model = new OpenModel("settings.3mf", file, () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    expect(await model.items("plate2", 0)).toMatchObject([
      { name: "Square & leg", index: 0 },
      { name: "Assembly", index: 1 },
      { name: "Assembly (copy 1)", index: 2 },
    ]);
    const local = {
      i0: { walls: 7 },
      i1: { walls: 3 },
      "i1.p1.f0": { walls: 5 },
      i2: { walls: 3 },
      "i2.p1.f0": { walls: 5 },
    };
    expect(model.plans.read("plate2")?.overrides).toEqual({ ...changed, local });
    const result = await model.plans.prepare("plate2", {
      selection,
      limits: { features: ["localSettings", "multiMaterial", "layerHeights"], tools: 2, maxInputBytes: 1024 },
      settings: [
        { scope: "machine", key: "nozzle" },
        { scope: "process", key: "height" },
        { scope: "filament", key: "temp" },
        { scope: "process", key: "walls" },
      ],
      async validate(input, actual) {
        expect(actual.local).toEqual(local);
        expect(JSON.parse(input.plate).objects).toMatchObject([
          { id: "i0", parts: [{ id: "i0.p0.f0" }] },
          { id: "i1", parts: [{ id: "i1.p0.f0" }, { id: "i1.p1.f0" }] },
          { id: "i2", parts: [{ id: "i2.p0.f0" }, { id: "i2.p1.f0" }] },
        ]);
        return { status: "ready", checked: true };
      },
    });
    expect(result).toMatchObject({ status: "ready", checked: true });
    const [square] = (await model.items("plate2", 0)) ?? [];
    if (!square?.ref) throw new Error("Missing square");
    expect(model.parts.edit({ type: "remove-part", from: "plate2", part: square.ref })).toBe(true);
    const rewritten = await model.writeEditable();
    if (rewritten.status !== "ready") throw new Error(JSON.stringify(rewritten));
    const reopened = await side(rewritten.file);
    expect(reopened.editor.read("plate2")?.plan?.settings.values().next().value?.local).toEqual([
      { ref: { source: 0, plate: 1, index: 0 }, values: { walls: 3 } },
      { ref: { source: 0, plate: 1, index: 0 }, volume: { part: 1, first: 0 }, values: { walls: 5 } },
      { ref: { source: 0, plate: 1, index: 1 }, values: { walls: 3 } },
      { ref: { source: 0, plate: 1, index: 1 }, volume: { part: 1, first: 0 }, values: { walls: 5 } },
    ]);
  } finally {
    model.close();
  }
});

test("a moved part carries its local profile to an unconfigured plate without copying global settings", async () => {
  const worker = await side(stl(), "Bracket.stl");
  const { editor } = worker;
  expect(editor.command({ type: "select", plate: "plate1", selection })).toBe(true);
  expect(
    editor.command({
      type: "configure",
      plate: "plate1",
      selection,
      overrides: { ...overrides, local: { i0: { walls: 3 } } },
    }),
  ).toBe(true);
  expect(editor.command({ type: "insert-plate", index: 0 })).toBe(true);
  expect(editor.beginMove("plate1", original)("plate2")?.apply()).toBe("plate2");
  expect(editor.command({ type: "remove-plate", plate: "plate1" })).toBe(true);
  const reopened = await side(await save(worker));
  const plan = reopened.editor.read("plate2")?.plan;
  expect(plan?.selection).toBeNull();
  expect(plan?.settings.values().next().value).toEqual({
    distributionId: selection.distributionId,
    machine: {},
    process: {},
    filaments: [{}, {}],
    local: [{ ref: original, values: { walls: 3 } }],
  });
});

test("only real part and volume addresses can become saved overrides", async () => {
  const { send, editor } = await side(await input());
  expect(editor.command({ type: "select", plate: "plate1", selection })).toBe(true);
  for (const id of ["i99", "i0.p2.f0", "i0.p1.f1"]) {
    expect(
      editor.command({
        type: "configure",
        plate: "plate1",
        selection,
        overrides: { ...overrides, local: { [id]: { walls: 3 } } },
      }),
    ).toBe(true);
    expect(await send({ type: "write-editable", id: 1, revisions: [], document: editor.snapshot() })).toMatchObject({
      result: { status: "review", canSave: false, losses: [{ detail: "Unresolved part settings on plate1" }] },
    });
  }
});

test("an unverified source bed or unresolved membership does not produce substitute geometry", async () => {
  const root = `<resources>${triangle}</resources><build><item objectid="7"/></build>`;
  const file = await packageOf(root, {
    "Metadata/model_settings.config": `<config>${plate(1, "")}${plate(2, member(7))}</config>`,
  });
  const unplaced = await side(file);
  expect(
    await unplaced.send({ type: "write-editable", id: 1, revisions: [], document: unplaced.editor.snapshot() }),
  ).toMatchObject({
    result: { status: "review", losses: [{ detail: "Unknown origin for plate2" }, { detail: expect.any(String) }] },
  });
  const { send, editor } = await side(stl(), "Bracket.stl");
  expect(editor.editParts({ type: "remove-part", from: "plate1", part: { ...original, index: 99 } })).toBe(true);
  expect(await send({ type: "write-editable", id: 1, revisions: [], document: editor.snapshot() })).toMatchObject({
    result: { status: "review", losses: [{ detail: "Unresolved membership for plate1" }] },
  });
});

test("file-size checks refuse before expanding oversize mesh XML", async () => {
  const dense = await side(stl(83_334), "Dense.stl");
  expect(
    await dense.send({ type: "write-editable", id: 1, revisions: [], document: dense.editor.snapshot() }),
  ).toMatchObject({
    result: { status: "too-large" },
  });
});

test("the worker only omits known toolpaths and thumbnails after an exact review", async () => {
  const root = `<resources>${triangle}</resources><build><item objectid="7"/></build>`;
  const file = await packageOf(root, {
    "Metadata/plate_1.gcode": "G1 X3",
    "Metadata/plate_1.png": "thumbnail",
    "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="start" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${modelPath}"/>
      <Relationship Id="thumbnail" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/thumbnail" Target="/Metadata/plate_1.png"/>
      </Relationships>`,
  });
  const { send, editor } = await side(file);
  const request = { type: "write-editable", id: 1, document: editor.snapshot(), revisions: [] } as const;
  const reply = await send(request);
  if (reply.type !== "write-editable" || reply.result.status !== "review") throw new Error(JSON.stringify(reply));
  const { losses } = reply.result;
  expect(reply.result.canSave).toBe(true);
  expect(reply.result).not.toHaveProperty("file");
  expect(losses.map(({ detail }) => detail)).toEqual([
    "Previously sliced toolpath",
    "Thumbnail image",
    "Thumbnail relationship",
  ]);
  expect(await send({ ...request, approved: losses.slice(1) })).toEqual(reply);
  const converted = await send({ ...request, approved: losses });
  if (converted.type !== "write-editable" || converted.result.status !== "converted")
    throw new Error(JSON.stringify(converted));
  const reopened = await readPlates(converted.result.file);
  expect(reopened).toMatchObject({ status: "ready", plates: [{ items: [{ printable: true }] }] });
  const archive = await Archive.open(converted.result.file, { entries: 10, bytes: 1024 * 1024 });
  expect(archive.paths).toEqual(["[Content_Types].xml", "_rels/.rels", "3D/3dmodel.model", EDITABLE_PATH]);
});

test("reviewing an STL material header does not authorize a later document or a cancelled write", async () => {
  const model = new OpenModel("Color.stl", stl(1, "COLOR=", 0x8001), () => new ModelPort());
  try {
    expect(await model.opened).toMatchObject({ status: "ready" });
    const review = await model.writeEditable();
    if (review.status !== "review" || !review.confirm) throw new Error(JSON.stringify(review));
    expect(review.losses).toEqual([
      { source: "Color.stl", path: "", detail: "STL facet attributes" },
      { source: "Color.stl", path: "", detail: "STL material header" },
    ]);
    const cancel = new AbortController();
    cancel.abort();
    expect(await review.confirm(cancel.signal)).toEqual({ status: "cancelled" });
    expect(model.command({ type: "rename-plate", plate: "plate1", name: "Changed after review" })).toBe(true);
    expect(await review.confirm()).toEqual({ status: "stale" });
  } finally {
    model.close();
  }
});

test("an edited placement whose extent exceeds the 3MF reader's limit is refused", async () => {
  const { send, editor } = await side(stl(), "Bracket.stl");
  const tooFar: Transform = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
    [10_000_000, 0, 0],
  ];
  expect(
    editor.editParts({ type: "position-parts", from: "plate1", placements: [{ part: original, transform: tooFar }] }),
  ).toBe(true);
  expect(await send({ type: "write-editable", id: 1, revisions: [], document: editor.snapshot() })).toMatchObject({
    result: { status: "review", losses: [{ detail: "Generated 3MF did not reopen cleanly" }] },
  });
});
