import { expect, test } from "bun:test";
import { digestOf } from "@prism3d/shared/cad/result";
import { type Files, readPackage, writePackage } from "../../package/package";
import { type Design, EMPTY_DESIGN } from "../design";
import { DesignHistory } from "../history";
import { StepTypes } from "../step-types";
import { counter } from "./fixtures";

const types = new StepTypes([
  {
    type: "surface",
    version: 1,
    fields: {
      source: { kind: "attachment" },
      layers: {
        kind: "list",
        min: 0,
        max: 8,
        optional: true,
        of: { kind: "group", fields: { mask: { kind: "attachment" } } },
      },
    },
  },
]);
const first = new Uint8Array([1, 2, 3]);
const next = new Uint8Array([4, 5, 6]);
const mask = new Uint8Array([7, 8]);
const files = (...items: Uint8Array<ArrayBuffer>[]) => new Map(items.map((bytes) => [digestOf(bytes), bytes]));
const id = "s_body";
const add = (bytes: Uint8Array) => ({
  type: "step.add",
  id,
  name: "Figure",
  step: "surface",
  input: { source: digestOf(bytes) },
});
const edit = (bytes: Uint8Array) => ({ type: "step.change", step: id, input: { source: digestOf(bytes) } });
const open = (design: Design = EMPTY_DESIGN, initial: Files = files(), maxBytes = 100) =>
  new DesignHistory(design, { types, newId: counter() }, 1, { files: initial, maxBytes });

test("malformed and excessive payloads never produce an edit", () => {
  const history = open();
  for (const supplied of [new Map([["bad", first]]), files(new Uint8Array())]) {
    expect(history.run(add(first), 1, "person", supplied)).toEqual({
      ok: false,
      refusal: { code: "invalid", field: "files" },
    });
  }
  const many = new Map(Array.from({ length: 1001 }, (_, i) => [String(i), first] as const));
  expect(history.run(add(first), 1, "agent", many)).toEqual({ ok: false, refusal: { code: "too-large" } });
  const oversized = new Uint8Array(101);
  expect(history.run(add(oversized), 1, "agent", files(oversized))).toEqual({
    ok: false,
    refusal: { code: "too-large" },
  });
  expect(history.canUndo).toBe(false);
});

test.each(["person", "agent"] as const)(
  "one %s edit owns a copy of its referenced bytes, not the caller's buffer",
  (by) => {
    const history = open();
    const source = first.slice();
    expect(history.run(add(source), 1, by, files(source))).toEqual({ ok: true, value: [id] });
    source.fill(0);
    expect(history.state).toEqual({
      number: 2,
      design: {
        ...EMPTY_DESIGN,
        steps: [
          {
            type: "surface",
            version: 1,
            id,
            name: "Figure",
            enabled: true,
            madeBy: by,
            input: { source: digestOf(first) },
          },
        ],
      },
    });
    const held = history.capture();
    expect(held.files).toEqual(files(first));
    held.files.get(digestOf(first))?.fill(0);
    expect(history.capture().files).toEqual(files(first));
    history.undo();
    expect(history.capture()).toEqual({ design: EMPTY_DESIGN, files: files() });
    history.redo();
    expect(history.capture().files).toEqual(files(first));
  },
);

test("overlapping native writes capture the matching design and only its live source versions", async () => {
  const history = open();
  expect(history.run(add(first), 1, "person", files(first)).ok).toBe(true);
  const earlier = writePackage(history.capture());
  const change = {
    ...edit(next),
    input: { source: digestOf(next), layers: [{ mask: digestOf(mask) }, { mask: digestOf(mask) }] },
  };
  expect(history.run(change, 2, "agent", files(mask, next)).ok).toBe(true);
  const later = writePackage(history.capture());
  history.undo();
  expect(history.capture().files).toEqual(files(first));
  for (const [writing, bytes, expected] of [
    [earlier, first, files(first)],
    [later, next, files(next, mask)],
  ] as const) {
    const blob = await writing;
    if (!blob) throw new Error("Expected a package");
    const read = await readPackage(blob, types);
    if (read.status !== "ready") throw new Error(read.status);
    expect(read.design.steps[0]?.input["source"]).toBe(digestOf(bytes));
    expect(read.files).toEqual(expected);
    const reopened = open(read.design, read.files);
    expect(reopened.capture().files).toEqual(expected);
  }
});

test("a group can share new bytes across steps and a disabled step still retains them", () => {
  const history = open();
  const second = { ...add(first), id: "s_copy", name: "Other" };
  expect(history.run({ type: "group", commands: [add(first), second] }, 1, "person", files(first)).ok).toBe(true);
  const commands = [
    { type: "step.remove", step: id },
    { type: "step.change", step: second.id, enabled: false },
  ];
  expect(history.run({ type: "group", commands }, 2, "agent").ok).toBe(true);
  expect(history.capture().files).toEqual(files(first));
  expect(history.run({ type: "step.remove", step: second.id }, 3, "person").ok).toBe(true);
  expect(history.capture().files.size).toBe(0);
  history.undo();
  history.undo();
  expect(history.state.design.steps).toHaveLength(2);
  history.undo();
  expect(history.capture().files.size).toBe(0);
});

test("missing nested input, payload mismatch, unrelated bytes, stale state and failed groups leave redo intact", () => {
  const history = open();
  history.run(add(first), 1, "person", files(first));
  history.run(edit(next), 2, "person", files(next));
  history.undo();
  const before = history.state;
  const change = { ...edit(first), input: { source: digestOf(first), layers: [{ mask: digestOf(mask) }] } };
  expect(history.run(change, 4, "person")).toEqual({
    ok: false,
    refusal: { code: "not-found", field: "input.layers.0.mask" },
  });
  expect(history.run(edit(next), 4, "person")).toEqual({
    ok: false,
    refusal: { code: "not-found", field: "input.source" },
  });
  expect(history.run(edit(next), 4, "agent", new Map([[digestOf(next), first]]))).toEqual({
    ok: false,
    refusal: { code: "invalid", field: "files" },
  });
  expect(history.run(change, 4, "agent", files(mask, next))).toEqual({
    ok: false,
    refusal: { code: "invalid", field: "files" },
  });
  expect(history.run(change, 2, "agent", files(mask))).toEqual({ ok: false, refusal: { code: "changed", state: 4 } });
  expect(history.run({ type: "group", commands: [change, { type: "unknown" }] }, 4, "person", files(mask))).toEqual({
    ok: false,
    refusal: { code: "invalid", field: "type", command: 1 },
  });
  expect(history.state).toBe(before);
  expect(history.capture().files).toEqual(files(first));
  history.redo();
  expect(history.capture().files).toEqual(files(next));
});

test("a branch reclaims redo-only bytes, not the source pinned by undo or a captured writer", () => {
  const history = open(EMPTY_DESIGN, files(), 6);
  history.run(add(first), 1, "person", files(first));
  history.run(edit(next), 2, "agent", files(next));
  const captured = history.capture();
  expect(history.run(edit(mask), 3, "person", files(mask))).toEqual({ ok: false, refusal: { code: "too-large" } });
  history.undo();
  expect(history.run(edit(mask), 4, "person", files(mask)).ok).toBe(true);
  expect(history.canRedo).toBe(false);
  expect(history.capture().files).toEqual(files(mask));
  expect(captured.files).toEqual(files(next));
  history.undo();
  expect(history.capture().files).toEqual(files(first));
});

test("the retained budget counts a digest once, including when a version is reused", () => {
  const history = open(EMPTY_DESIGN, files(), 6);
  for (const [i, bytes] of [first, next, first, next].entries()) {
    const command = i === 0 ? add(bytes) : edit(bytes);
    expect(history.run(command, i + 1, "person", files(bytes)).ok).toBe(true);
  }
  expect(history.run(edit(first), 5, "agent", new Map([[digestOf(first), next]]))).toEqual({
    ok: false,
    refusal: { code: "invalid", field: "files" },
  });
  expect(history.run(edit(first), 5, "person", files(first)).ok).toBe(true);
});

test("a pre-existing missing source is repairable; an opaque package file survives unrelated edits", () => {
  const initial = files(mask);
  const original = {
    ...EMPTY_DESIGN,
    steps: [{ ...add(first), type: "surface", madeBy: "person", enabled: true, version: 1 }],
  } as const;
  const history = open(original, initial);
  initial.clear();
  expect(history.run({ type: "design.units", units: "in" }, 1, "person").ok).toBe(true);
  expect(history.run({ type: "step.change", step: id, name: "Repair me" }, 2, "person").ok).toBe(true);
  expect(history.capture().files).toEqual(files(mask));
  expect(history.run(edit(next), 3, "person", files(next)).ok).toBe(true);
  expect(history.capture().files).toEqual(files(mask, next));
  history.undo();
  expect(history.capture().files).toEqual(files(mask));
});

test("a missing dependency can shift list index but cannot be introduced into a different step", () => {
  const source = digestOf(first);
  const missing = { mask: digestOf(mask) };
  const original = {
    ...EMPTY_DESIGN,
    steps: [
      {
        ...add(first),
        type: "surface",
        madeBy: "person",
        enabled: true,
        version: 1,
        input: { source, layers: [{ mask: digestOf(next) }, missing] },
      },
    ],
  } as const;
  const history = open(original, files(first, next));
  const input = { source, layers: [missing] };
  expect(history.run({ ...edit(first), input }, 1, "person")).toEqual({ ok: true, value: [] });
  expect(history.capture()).toEqual({
    design: { ...original, steps: [{ ...original.steps[0], input }] },
    files: files(first),
  });
  const absent = "0".repeat(64);
  expect(history.run({ ...edit(first), input: { source, layers: [{ mask: absent }] } }, 2, "person")).toEqual({
    ok: false,
    refusal: { code: "not-found", field: "input.layers.0.mask" },
  });
  expect(history.run({ ...add(first), id: "s_other", input }, 2, "agent")).toEqual({
    ok: false,
    refusal: { code: "not-found", field: "input.layers.0.mask" },
  });
});

test("unknown steps and their attachments are preserved read-only", () => {
  const design = {
    ...EMPTY_DESIGN,
    steps: [{ ...add(first), type: "future", version: 2, madeBy: "person", enabled: true }],
  } as const;
  const history = open(design, files(first));
  expect(history.run(edit(next), 1, "agent", files(next))).toEqual({
    ok: false,
    refusal: { code: "unavailable", steps: [id] },
  });
  expect(history.capture()).toEqual({ design, files: files(first) });
});
