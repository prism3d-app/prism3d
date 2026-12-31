import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { OtherEngine } from "../../build/__tests__/steps";
import type { RevolveInput } from "../../build/revolve";
import { type Design, EMPTY_DESIGN, type Step } from "../../design/design";
import { freshStorage } from "../../drafts/__tests__/fresh";
import { readPackage } from "../../package/package";
import { STEP_TYPES } from "../../step-types";
import { OpenDesign } from "../open-design";
import { LocalWorker } from "./workers";

beforeEach(freshStorage);

const sketch: Step = {
  id: "s_ring",
  type: "sketch",
  version: 11,
  name: "Section",
  enabled: true,
  madeBy: "person",
  input: {
    shape: "rectangle",
    plane: "xy",
    x: "5 mm",
    y: "2 mm",
    width: "3 mm",
    height: "4 mm",
    construction: [{ id: "axis", startX: "0 mm", startY: "0 mm", endX: "0 mm", endY: "2 mm" }],
  },
};
const input: RevolveInput = {
  profile: { kind: "step", step: sketch.id },
  axis: { kind: "item", step: sketch.id, item: "axis" },
  angle: "turn",
};
const unrelated: Step = {
  id: "s_other",
  type: "extrude",
  version: 1,
  name: "Another body",
  enabled: true,
  madeBy: "person",
  input: { profile: input.profile, distance: "2 mm" },
};
const setup = {
  ...EMPTY_DESIGN,
  parameters: [{ id: "p_turn", name: "turn", kind: "angle", value: "90 deg", note: "" }] as const,
  steps: [sketch, unrelated],
};
const add = { type: "step.add", id: "s_revolve", step: "revolve", name: "Revolve 1", input };
const names = [`${unrelated.id}/1`, "s_revolve/1"];
const opened = (source: Design | Blob = setup) =>
  new OpenDesign("Ring", source, {}, () => new LocalWorker({ start: async () => new OtherEngine() }));
const visible = (model: OpenDesign, number: number, bodies = names) =>
  waitFor(() => expect(model.shown.view).toEqual({ number, bodies }));

async function volume(model: OpenDesign, number: number, body = "s_revolve/1") {
  const measured = await model.measure(number, [{ body, kind: "body", index: 0 }]);
  if (measured?.kind !== "body") throw new Error("Expected a solid to measure");
  return measured.volumeMm3;
}

test("native Revolve saves its named axis, rebuilds after a formula edit and undoes without changing the other solid", async () => {
  const model = opened();
  try {
    await visible(model, 1, names.slice(0, 1));
    expect(await model.run(add)).toEqual({ ok: true, value: ["s_revolve"] });
    await visible(model, 2);
    expect(await volume(model, 2)).toBeCloseTo(39 * Math.PI, 6);
    expect(await volume(model, 2, names[0])).toBeCloseTo(24, 6);

    expect(await model.run({ type: "parameter.change", parameter: "p_turn", value: "360 deg" })).toMatchObject({
      ok: true,
    });
    await visible(model, 3);
    expect(await volume(model, 3)).toBeCloseTo(156 * Math.PI, 6);
    model.undo();
    await visible(model, 4);
    expect(await volume(model, 4)).toBeCloseTo(39 * Math.PI, 6);

    const file = await model.pack();
    if (!file) throw new Error("Expected a saved design");
    const saved = await readPackage(file, STEP_TYPES);
    expect(saved.status).toBe("ready");
    if (saved.status !== "ready") return;
    expect(saved.design.steps.at(-1)).toMatchObject({ id: "s_revolve", type: "revolve", version: 1, input });
    const reopened = opened(file);
    try {
      await visible(reopened, 1);
      expect(await volume(reopened, 1)).toBeCloseTo(39 * Math.PI, 6);
    } finally {
      reopened.close();
    }

    model.undo();
    await visible(model, 5, names.slice(0, 1));
    expect(await volume(model, 5, names[0])).toBeCloseTo(24, 6);
  } finally {
    model.close();
  }
});

test("a lost named axis keeps the last good bodies and identifies the field to repair", async () => {
  const model = opened();
  try {
    await visible(model, 1, names.slice(0, 1));
    await model.run(add);
    await visible(model, 2);
    const prior = model.drawing.bodies;
    await model.run({
      type: "step.change",
      step: "s_revolve",
      input: { ...input, axis: { kind: "item", step: sketch.id, item: "lost" } },
    });
    await waitFor(() =>
      expect(model.shown.failures.get("s_revolve")).toEqual({ reason: "missing", field: "input.axis" }),
    );
    expect(model.drawing.bodies).toBe(prior);
    model.undo();
    await visible(model, 4);
    expect(await volume(model, 4)).toBeCloseTo(39 * Math.PI, 6);
  } finally {
    model.close();
  }
});

test("uses a straight named model edge without retaining an engine ordinal", async () => {
  const model = opened();
  const edge = { kind: "edge", faces: ["s_other/start", "s_other/side/left"] } as const;
  try {
    await visible(model, 1, names.slice(0, 1));
    expect(await model.run({ ...add, input: { ...input, axis: edge } })).toMatchObject({ ok: true });
    await visible(model, 2);
    expect(await volume(model, 2)).toBeCloseTo(9 * Math.PI, 6);
    expect(await volume(model, 2, names[0])).toBeCloseTo(24, 6);
    const file = await model.pack();
    if (!file) throw new Error("Expected a saved design");
    const reopened = opened(file);
    try {
      await visible(reopened, 1);
      expect(await volume(reopened, 1)).toBeCloseTo(9 * Math.PI, 6);
    } finally {
      reopened.close();
    }
  } finally {
    model.close();
  }
});

test("refuses a curved named edge rather than using its chord", async () => {
  const circular: Step = {
    ...sketch,
    id: "s_round",
    version: 2,
    input: { shape: "circle", plane: "xy", x: "1 mm", y: "1 mm", diameter: "2 mm" },
  };
  const cylinder: Step = {
    ...unrelated,
    id: "s_cylinder",
    input: { profile: { kind: "step", step: circular.id }, distance: "2 mm" },
  };
  const model = opened({ ...setup, steps: [sketch, circular, cylinder] });
  try {
    await visible(model, 1, ["s_cylinder/1"]);
    const curved = { kind: "edge", faces: ["s_cylinder/start", "s_cylinder/side/rim"] };
    expect(await model.run({ ...add, input: { ...input, axis: curved } })).toMatchObject({ ok: true });
    await waitFor(() => expect(model.shown.failures.get("s_revolve")).toEqual({ reason: "impossible", items: [] }));
    expect(model.shown.view).toEqual({ number: 1, bodies: ["s_cylinder/1"] });
  } finally {
    model.close();
  }
});

test("does not silently use an outline edge when an axis item is ambiguous", async () => {
  const axisGuide = { id: "left", startX: "0 mm", startY: "0 mm", endX: "0 mm", endY: "2 mm" };
  const model = opened({ ...setup, steps: [{ ...sketch, input: { ...sketch.input, construction: [axisGuide] } }] });
  try {
    await visible(model, 1, []);
    const axis = { kind: "item", step: sketch.id, item: "left" };
    expect(await model.run({ ...add, input: { ...input, axis } })).toMatchObject({ ok: true });
    await waitFor(() =>
      expect(model.shown.failures.get("s_revolve")).toEqual({ reason: "ambiguous", field: "input.axis" }),
    );
  } finally {
    model.close();
  }
});

test("refuses a named curved sketch item as an axis without changing the current design", async () => {
  const circular: Step = {
    ...sketch,
    id: "s_round",
    version: 2,
    input: { shape: "circle", plane: "xy", x: "1 mm", y: "1 mm", diameter: "2 mm" },
  };
  const model = opened({ ...setup, steps: [sketch, circular, unrelated] });
  try {
    await visible(model, 1, names.slice(0, 1));
    const axis = { kind: "item", step: circular.id, item: "rim" };
    expect(await model.run({ ...add, input: { ...input, axis } })).toMatchObject({ ok: true });
    await waitFor(() =>
      expect(model.shown.failures.get("s_revolve")).toEqual({ reason: "impossible", items: ["rim"] }),
    );
    expect(await volume(model, 1, names[0])).toBeCloseTo(24, 6);
  } finally {
    model.close();
  }
});
