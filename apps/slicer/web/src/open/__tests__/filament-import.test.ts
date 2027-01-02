import { expect, test } from "bun:test";
import { Archive, writeArchive } from "@prism3d/shared/archive";
import { EDITABLE_PATH } from "../../import/editable-manifest";
import { readPlates } from "../../import/plates";
import { type DocumentSnapshot, EditorDocument } from "../editor-document";
import { type FromWorker, type ToWorker, WorkerSide } from "../worker-side";
import { mesh, plateProject } from "./plate-project";

const field = (value: string) => `<metadata key="extruder" value="${value}"/>`;
const table = (value: string) => `<object id="7">${field(value)}</object>`;
const original = { source: 0, plate: 1, index: 0 };
const painted = mesh(7, 'paint_color="8"');

async function open(file: Blob) {
  const messages: FromWorker[] = [];
  const worker = new WorkerSide((message) => messages.push(message));
  async function send(request: ToWorker) {
    await worker.receive(request);
    const message = messages.pop();
    if (!message) throw new Error(`No response to ${request.type}`);
    return message;
  }
  const opened = await send({ type: "open", name: "Bracket.3mf", file });
  if (opened.type !== "opened" || opened.result.status !== "ready") throw new Error(JSON.stringify(opened));
  const editor = new EditorDocument(
    () => true,
    () => {},
  );
  editor.open(opened.result.plates, undefined, opened.result.document);
  async function write(document: DocumentSnapshot = editor.snapshot()) {
    const message = await send({ type: "write-editable", id: 1, revisions: [], document });
    if (message.type !== "write-editable") throw new Error("Missing writer result");
    return message.result;
  }
  return { editor, write, send };
}

test("worker rows report the object's zero-based default without creating an edit", async () => {
  for (const [extruder, filament] of [
    ["1", 0],
    ["256", 255],
  ] as const) {
    const { send, editor } = await open(await plateProject(painted, table(extruder)));
    const result = await send({ type: "items", id: 1, plate: 1, offset: 0 });
    expect(result).toMatchObject({ rows: [{ ref: original, filament }] });
    expect(editor.snapshot().plates[0]).not.toHaveProperty("filaments");
  }
});

test("no object assignment means no invented first-slot override", async () => {
  const { send, write } = await open(await plateProject(painted, ""));
  const result = await send({ type: "items", id: 1, plate: 1, offset: 0 });
  if (result.type !== "items") throw new Error("Missing item page");
  expect(result.rows[0]).not.toHaveProperty("filament");
  const saved = await write();
  if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
  expect((await open(saved.file)).editor.read("plate1")).not.toHaveProperty("filaments");
});

test("worker pages deduplicate paint across shared leaves and split faces, excluding inheritance and support", async () => {
  const group = `<object id="7"><components>
    <component objectid="8"/><component objectid="9"/><component objectid="8"/>
  </components></object>`;
  const shapes = mesh(8, 'paint_color="048A" paint_supports="8"') + mesh(9, 'paint_color="0C"') + group;
  const { send } = await open(await plateProject(shapes, table("5")));
  expect(await send({ type: "items", id: 1, plate: 2, offset: 0 })).toMatchObject({
    rows: [
      { filament: 4, paintedFilaments: [0, 1, 2] },
      { filament: 4, paintedFilaments: [0, 1, 2] },
    ],
  });
  const clean = await open(await plateProject(mesh(7, 'paint_color="0" paint_seam="4"'), table("257")));
  const page = await clean.send({ type: "items", id: 2, plate: 1, offset: 0 });
  if (page.type !== "items") throw new Error("Missing item page");
  expect(page.rows[0]).not.toHaveProperty("filament");
  expect(page.rows[0]).not.toHaveProperty("paintedFilaments");
});

test("a staged editable part keeps the source item's own default through copy and export", async () => {
  const raw = await open(await plateProject(painted, table("4")));
  const saved = await raw.write();
  if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
  // A staged file cannot contribute a second project's settings.
  const archive = await Archive.open(saved.file, { entries: 10, bytes: 1024 * 1024 });
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const path of archive.paths) {
    if (path !== "Metadata/project_settings.config") entries.set(path, await archive.read(path));
  }
  const { editor, send, write } = await open(await plateProject(mesh(7, ""), table("1")));
  const file = await writeArchive(entries);
  const load = await send({ type: "load-parts", id: 1, name: "Added.3mf", file, source: 1 });
  expect(load).toMatchObject({ result: { status: "ready" } });
  const copy = { source: 1, plate: 2, index: 2, copy: 1 };
  const membership = { excluded: [], added: [copy] };
  const page = await send({ type: "items", id: 2, plate: 1, offset: 1, membership });
  expect(page).toMatchObject({ rows: [{ ref: copy, filament: 3, paintedFilaments: [1] }] });
  const document = editor.snapshot();
  const plates = document.plates.map((plate) => (plate.id === "plate1" ? { ...plate, membership } : plate));
  const result = await write({ ...document, plates, nextCopy: 2 });
  if (result.status !== "ready") throw new Error(JSON.stringify(result));
  expect((await open(result.file)).editor.read("plate1")?.filaments).toEqual([
    { ref: original, slot: 0 },
    { ref: { ...original, index: 1 }, slot: 3 },
  ]);
});

test("an override on a reordered instance wins over its source default without replacing paint", async () => {
  const { editor, write } = await open(await plateProject(painted, table("3")));
  editor.command({ type: "reorder-plate", plate: "plate2", index: 0 });
  const document = editor.snapshot();
  const [first, second] = document.plates;
  if (!first || !second) throw new Error("Missing plates");
  const filaments = [{ ref: { source: 0, plate: 2, index: 2 }, slot: 0 }];
  const saved = await write({ ...document, plates: [{ ...first, filaments }, second] });
  if (saved.status !== "ready") throw new Error(JSON.stringify(saved));
  const loaded = await readPlates(saved.file);
  if (loaded.status !== "ready") throw new Error(JSON.stringify(loaded));
  const states: number[] = [];
  for (const layers of loaded.paint.values()) {
    for (const layer of layers) layer.visit({ split() {}, leaf: (_, state) => states.push(state) });
  }
  expect(states).toEqual([2]);
  const reopened = await open(saved.file);
  expect(reopened.editor.hasChanges).toBe(false);
  expect(reopened.editor.read("plate2")?.filaments).toEqual([
    { ref: original, slot: 2 },
    { ref: { ...original, index: 1 }, slot: 0 },
  ]);
  expect(reopened.editor.read("plate1")?.filaments).toEqual([{ ref: { source: 0, plate: 2, index: 2 }, slot: 2 }]);
  const again = await reopened.write();
  if (again.status !== "ready") throw new Error(JSON.stringify(again));
  expect((await open(again.file)).editor.snapshot()).toEqual(reopened.editor.snapshot());
});

test("invalid or unrepresented object fields, volume settings and unrelated sidecars still block save", async () => {
  const invalid = [
    ...["0", "257", "1.5", "x"].map(table),
    `<object id="7"/>`,
    `<object id="99">${field("1")}</object>`,
    `<object id="7" extra="1">${field("1")}</object>`,
    `<object id="7"><metadata key="extruder" value="1" extra="2"/></object>`,
    `<object id="7">${field("1")}${field("2")}</object>`,
    `<object id="7">${field("1")}<metadata key="name" value="Clip"/></object>`,
    `<object id="7">${field("1")}<volume firstid="0" lastid="0">${field("2")}</volume></object>`,
    `<object id="7">${field("1")}<part id="7" subtype="normal_part">${field("2")}</part></object>`,
  ];
  for (const record of invalid) {
    const { write } = await open(await plateProject(painted, record));
    expect(await write()).toMatchObject({ status: "review", canSave: false });
  }
  const { write } = await open(await plateProject(painted, table("1"), { "Metadata/other.config": "unknown" }));
  expect(await write()).toMatchObject({
    status: "review",
    canSave: false,
    losses: [{ path: "Metadata/other.config" }],
  });
});

test("a malformed or unbound override cannot fall back to the imported default at save", async () => {
  const { editor, write } = await open(await plateProject(painted, table("3")));
  const document = editor.snapshot();
  const [first, second] = document.plates;
  if (!first || !second) throw new Error("Missing plates");
  const entry = { ref: original, slot: 0 };
  for (const filaments of [[entry, entry], [{ ...entry, slot: 256 }], [{ ref: { ...original, index: 9 }, slot: 1 }]]) {
    expect(await write({ ...document, plates: [{ ...first, filaments }, second] })).toMatchObject({
      status: "review",
      canSave: false,
    });
  }
});

test("each editable build item accepts only a slot in the fixed range", async () => {
  async function read(filament: unknown) {
    const parts = [0, 1, 2].map((item) => ({ item, object: 7, locked: false, source: 0, filament }));
    const plates = [{ id: "plate1", name: null, locked: false, plan: null, parts }];
    const manifest = { version: 1, nextPlate: 2, nextCopy: 1, origins: [{ name: "Part" }], plates };
    return readPlates(await plateProject(painted, "", { [EDITABLE_PATH]: JSON.stringify(manifest) }));
  }
  expect(await read(255)).toMatchObject({ status: "ready" });
  for (const slot of [-1, 256, 1.5, "0", null, { slot: 1 }]) {
    expect(await read(slot)).toEqual({ status: "damaged", at: EDITABLE_PATH });
  }
});
