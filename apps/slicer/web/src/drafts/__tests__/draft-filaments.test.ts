import { expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { IDBFactory } from "fake-indexeddb";
import { newPlate } from "../../open/editor-plates";
import { assignedSlot } from "../../open/part-filaments";
import { type Draft, personalDraftAccess } from "../draft";
import { DraftStore } from "../indexed-drafts";
import { draftPayload } from "../validate-draft";

const original = { source: 0, plate: 1, index: 0 };
const staged = { ...original, source: 1 };
const copy = { ...staged, copy: 1 };
const entry = { ref: original, slot: 0 };
const membership = { excluded: [], added: [staged, copy] };
const plate = {
  ...newPlate("plate1"),
  sourceNumber: 1,
  membership,
  filaments: [entry, { ref: staged, slot: 1 }, { ref: copy, slot: 255 }],
};
const info = {
  version: 1,
  id: "clip",
  stamp: "one",
  editedAt: 1_780_000_000_000,
  profile: "maker",
  name: "Clip.stl",
  bytes: 2,
} as const;

function draft(): Draft {
  const document = { nextPlate: 3, nextCopy: 2, plates: [plate] };
  const sources = [{ id: 1, name: "Added.stl", source: new Blob(["B"]) }];
  return { info, payload: { source: new Blob(["A"]), document, sources } };
}

test("a device write and read retain separate slots for primary, added and copied occurrences", async () => {
  const runtime = new BrowserRuntime({ installed: [] });
  runtime.setSession({
    epoch: 1,
    remembered: true,
    access: { role: "user", profile: info.profile, version: 1, printer_ids: [] },
  });
  const access = personalDraftAccess(runtime);
  if (!access) throw new Error("Missing draft session");
  // IndexedDB needs platform-cloneable Blobs, not Happy DOM's Blob.
  const previous = globalThis.Blob;
  Object.assign(globalThis, { Blob: NativeBlob });
  try {
    const store = new DraftStore(new IDBFactory(), () => info.editedAt);
    expect(await store.put(access, draft())).toBe("saved");
    const stored = await store.read(access, info.id);
    const restored = stored?.payload.document.plates[0];
    expect(assignedSlot(restored, original)).toBe(0);
    expect(assignedSlot(restored, staged)).toBe(1);
    expect(assignedSlot(restored, copy)).toBe(255);
  } finally {
    Object.assign(globalThis, { Blob: previous });
  }
});

test("draft validation checks ownership, issued sources and copies, sparse shape and bounded slots", () => {
  const { payload } = draft();
  const validate = (...plates: unknown[]) =>
    draftPayload({ ...payload, document: { ...payload.document, plates } }, info);
  expect(validate(plate)).toBe(true);
  expect(validate({ ...plate, membership: { ...membership, excluded: [0] } })).toBe(false);
  expect(validate({ ...plate, membership: { ...membership, added: [staged] } })).toBe(false);
  const sibling = { ...newPlate("plate2"), membership, filaments: [{ ref: copy, slot: 0 }] };
  expect(validate(plate, sibling)).toBe(false);
  for (const ref of [
    { ...staged, source: 2 },
    { ...copy, copy: 2 },
  ]) {
    const row = { ...plate, membership: { excluded: [], added: [ref] }, filaments: [{ ref, slot: 1 }] };
    expect(validate(row)).toBe(false);
  }
  for (const filaments of [
    [],
    null,
    [undefined],
    [entry, entry],
    [Object.assign(new Map(), entry)],
    [{ ref: original, slot: 1, index: 0 }],
    [{ ...entry, slot: 256 }],
    [{ ...entry, slot: -1 }],
    [{ ...entry, slot: 0.5 }],
    [{ ...entry, slot: "1" }],
    [{ ...entry, ref: { ...original, index: -1 } }],
  ]) {
    expect(validate({ ...plate, filaments })).toBe(false);
  }
});
