import { beforeEach, expect, test } from "bun:test";
import { digestOf } from "@prism3d/shared/cad/result";
import { waitFor } from "@testing-library/dom";
import { kinds, OtherEngine, slotted } from "../../build/__tests__/steps";
import { buildStep } from "../../build/build-step";
import type { Design, Step } from "../../design/design";
import { StepTypes } from "../../design/step-types";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { keepDraft, listDrafts, readDraft } from "../../drafts/drafts";
import { rectangle } from "../../engine/__tests__/model";
import type { Engine } from "../../engine/engine";
import { saved } from "../../package/__tests__/fixtures";
import { readPackage } from "../../package/package";
import { OpenDesign } from "../open-design";
import type { Origin } from "../origin";
import { LocalWorker } from "./workers";

beforeEach(freshStorage);
const first = new Uint8Array([8]);
const second = new Uint8Array([13]);
const untouched = new Uint8Array([21]);
const files = (...blobs: Uint8Array[]) => new Map(blobs.map((bytes) => [digestOf(bytes), bytes]));

const source = buildStep({
  type: "fixture/source",
  version: 1,
  fields: { file: { kind: "attachment" } },
  run: ({ file }, site) => {
    const [body] = site.importStep(file);
    return body === undefined ? {} : { bodies: new Map([...site.bodies, [`${site.step}/1`, body]]) };
  },
});
const types = new StepTypes([...kinds, source]);
const input = (bytes: Uint8Array) => ({ file: digestOf(bytes) });
const sourceStep = (id: string, bytes: Uint8Array): Step => ({
  id,
  type: source.type,
  version: source.version,
  name: id,
  enabled: true,
  madeBy: "person",
  input: input(bytes),
});
const fixture: Design = {
  ...slotted,
  steps: [...slotted.steps, sourceStep("s_first", first), sourceStep("s_fixed", untouched)],
};
const replace = { type: "step.change", step: "s_first", input: input(second) };
const resize = { type: "parameter.change", parameter: "p_width", value: "45 mm" };

/** The controlled source contains an exact prism width in mm. Body building and archives are real. */
class SourceEngine extends OtherEngine {
  override importStep(step: string, bytes: Uint8Array): ReturnType<Engine["importStep"]> {
    const width = bytes[0];
    if (!width) return { status: "no-solids" };
    bytes[0] = 0; // A consumer that overwrites its buffer must not change undo or saved bytes.
    const body = this.extrude(step, rectangle({ x: 100, y: 0, width, depth: 5, z: 0 }), 2);
    return { status: "ready", bodies: [body] };
  }
}

function open(file: Blob, origin: Origin = {}, keep = keepDraft) {
  const workers: LocalWorker[] = [];
  const design = new OpenDesign("Sources", file, origin, () => {
    const worker = new LocalWorker({ types, start: async () => new SourceEngine(), keep });
    workers.push(worker);
    return worker;
  });
  const built = () => waitFor(() => expect(design.shown.view?.number).toBe(design.shown.state.number));
  return { design, workers, built };
}

async function read(file: Blob | undefined) {
  if (!file) throw new Error("No package");
  const found = await readPackage(file, types);
  if (found.status !== "ready") throw new Error(found.status);
  return found;
}

function assertRevision(packed: Awaited<ReturnType<typeof read>>, bytes: Uint8Array, width = "40 mm") {
  expect(packed.design.steps.at(-2)?.input).toEqual(input(bytes));
  expect(packed.design.parameters.find(({ id }) => id === "p_width")?.value).toBe(width);
  expect(packed.files).toEqual(files(bytes, untouched));
  expect(packed.isCurrent).toBe(true);
  const points = packed.result?.bodies.find(({ id }) => id === "s_first/1")?.mesh.points;
  if (!points?.length) throw new Error("Expected source geometry");
  const xs = [...points].filter((_, index) => index % 3 === 0);
  expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(bytes[0] ?? 0);
}

test("overlapping packs, undo and redo retain their own bytes and the independent source", async () => {
  const { design, built } = open(await saved({ design: fixture, files: files(first, untouched) }));
  try {
    await built();
    const original = design.pack();
    expect(await design.run(replace, files(second))).toEqual({ ok: true, value: [] });
    await built();
    const replaced = design.pack();
    expect(await design.run(resize)).toEqual({ ok: true, value: [] });
    await built();
    assertRevision(await read(await original), first);
    assertRevision(await read(await replaced), second);
    assertRevision(await read(await design.pack()), second, "45 mm");
    design.undo();
    await waitFor(() => expect(design.shown.canRedo).toBe(true));
    design.undo();
    await built();
    assertRevision(await read(await design.pack()), first);
    design.redo();
    await built();
    assertRevision(await read(await design.pack()), second);
  } finally {
    design.close();
  }
});

async function draft() {
  const [stored] = await listDrafts("maker");
  const result = stored && (await readDraft(stored.id, "maker"));
  if (!result) throw new Error("No draft");
  return result;
}

test("quota failure keeps the old draft; a replacement worker restores acknowledged source bytes", async () => {
  let full = false;
  const keep: typeof keepDraft = (...args) =>
    full ? Promise.reject(new DOMException("Full", "QuotaExceededError")) : keepDraft(...args);
  const original = await saved({ design: fixture, files: files(first, untouched) });
  const { design, workers, built } = open(original, { profile: "maker" }, keep);
  try {
    await built();
    await design.run(resize);
    await waitFor(() => expect(design.shown.kept).toBe("kept"));
    assertRevision(await read((await draft()).file), first, "45 mm");
    full = true;
    await design.run(replace, files(second));
    await waitFor(() => expect(design.isAtRisk).toBe(true));
    assertRevision(await read((await draft()).file), first, "45 mm");

    workers[0]?.break();
    full = false;
    design.retry();
    await built();
    await waitFor(() => expect(design.shown.kept).toBe("kept"));
    const recovered = await read((await draft()).file);
    assertRevision(recovered, second, "45 mm");
    const reopened = open(await saved({ design: recovered.design, files: recovered.files }));
    try {
      await reopened.built();
      assertRevision(await read(await reopened.design.pack()), second, "45 mm");
    } finally {
      reopened.design.close();
    }
  } finally {
    design.close();
  }
});

test("supplying the same digest repairs an existing failed layer and undo removes that repair", async () => {
  const { design, built } = open(await saved({ design: fixture, files: files(untouched) }));
  try {
    const missing = new Map([["s_first", { reason: "attachment", problem: "missing" }]]);
    await waitFor(() => expect(design.shown.failures).toEqual(missing));
    expect(await design.run({ type: "step.change", step: "s_first", input: input(first) }, files(first))).toEqual({
      ok: true,
      value: [],
    });
    await built();
    assertRevision(await read(await design.pack()), first);
    design.undo();
    await waitFor(() => expect(design.shown.failures).toEqual(missing));
    expect((await read(await design.pack())).files).toEqual(files(untouched));
  } finally {
    design.close();
  }
});
