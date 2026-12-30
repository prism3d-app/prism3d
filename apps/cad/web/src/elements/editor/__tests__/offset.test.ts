import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN, type Step } from "../../../design/design";
import { arcCurve } from "../../../engine/arc";
import type { Flat } from "../../../engine/engine";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import type { SketchInput } from "../../../sketch/sketch";
import { element } from "../editor";
import { chainInput, shapeAfter } from "../offset-input";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

const sketch = (input: Step["input"]): Design => ({
  ...EMPTY_DESIGN,
  steps: [{ id: "s_first", type: "sketch", version: 12, name: "Outline", enabled: true, madeBy: "person", input }],
});
const plate = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "30 mm", height: "20 mm" };
const guide = { id: "shelf", startX: "0 mm", startY: "4 mm", endX: "20 mm", endY: "4 mm" };
const floor = { id: "line_1", length: "span", angle: "0 deg" };
const wall = { id: "line_2", length: "10 mm", angle: "90 deg" };
const corner = { shape: "line", plane: "xy", x: "0 mm", y: "0 mm", segments: [floor, wall], construction: [guide] };
const span = { id: "p_span", name: "span", kind: "length", value: "10 mm", note: "" } as const;
const sides = { left: "Left of the way it is drawn", right: "Right of the way it is drawn" };
const shrinks =
  "At this distance a segment would shrink to nothing. Use a smaller distance, or offset to the other side.";

async function mount(designValue: Design = EMPTY_DESIGN) {
  const design = new OpenDesign("Offset", designValue, {}, () => {
    return new LocalWorker({ start: async () => new OtherEngine() });
  });
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  const needs = within(editor);
  const button = (name: string) =>
    [...editor.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
  const press = async (name: string) => {
    const found = button(name);
    if (!found) throw new Error(`Missing ${name} button`);
    fireEvent.click(found);
    await editor.updateComplete;
  };
  const form = (name: string) => needs.queryByRole("form", { name, hidden: true });
  const submit = async (name = "Offset") => {
    fireEvent.submit(needs.getByRole("form", { name, hidden: true }));
    await editor.updateComplete;
  };
  const type = async (name: string, value: string) => {
    fireEvent.input(needs.getByLabelText(name), { target: { value } });
    await editor.updateComplete;
  };
  const list = (name: string) => needs.getByLabelText(name) as HTMLSelectElement;
  const options = (name: string) => [...list(name).options].map((option) => option.textContent?.trim());
  const chosen = (name: string) => options(name)[list(name).selectedIndex];
  const choose = async (name: string, label: string) => {
    list(name).selectedIndex = options(name).indexOf(label);
    fireEvent.change(list(name));
    await editor.updateComplete;
  };
  const sheet = () => {
    const svg = editor.querySelector<SVGSVGElement>("svg.cad-editor-sketch-sheet");
    if (!svg) throw new Error("Missing the sketch canvas");
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 500, height: 500 }) as DOMRect;
    return svg;
  };
  /** Click a place given in sketch millimetres. The sheet is square, so it fills the 500 pixel box. */
  const pick = async (x: number, y: number) => {
    const [left = 0, top = 0, width = 1] = (sheet().getAttribute("viewBox") ?? "").split(" ").map(Number);
    fireEvent.click(sheet(), { clientX: ((x - left) * 500) / width, clientY: ((-y - top) * 500) / width });
    await editor.updateComplete;
  };
  const numbers = (selector: string, names: readonly string[]) =>
    [...editor.querySelectorAll(selector)].map((shape) =>
      names.map((name) => Math.round(Number(shape.getAttribute(name)) * 1e6) / 1e6 + 0).join(" "),
    );
  const ends = (selector: string) => numbers(selector, ["x1", "y1", "x2", "y2"]);
  /** The dashed outline, in sheet coordinates. */
  const preview = () => ends('g[data-projection="preview"] line');
  const rings = () => numbers('g[data-projection="preview"] circle', ["cx", "cy", "r"]);
  const apply = () => button("Apply offset") as HTMLButtonElement;
  const steps = () => design.shown.state.design.steps;
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return {
    design,
    editor,
    needs,
    button,
    press,
    form,
    submit,
    type,
    options,
    chosen,
    choose,
    pick,
    ends,
    preview,
    rings,
    apply,
    steps,
  };
}

test("a saved rectangle is previewed outside and inside, and applying adds a new sketch and leaves it as it was", {
  timeout: 15_000,
}, async () => {
  const { design, needs, press, form, submit, type, options, choose, preview, apply, steps } = await mount(
    sketch(plate),
  );
  try {
    await press("Outline");
    await press("Offset");
    expect(form("Offset")).not.toBeNull();
    expect(form("Rectangle")).toBeNull();
    expect(document.activeElement?.id).toBe("cad-offset-distance");
    expect(options("Side")).toEqual(["Outside", "Inside"]);
    expect(apply().disabled).toBe(true);
    expect(preview()).toEqual([]);

    await type("Distance", "wide");
    needs.getByText("Enter a distance greater than zero.");
    await type("Distance", "-2");
    needs.getByText("Enter a distance greater than zero.");
    expect(apply().disabled).toBe(true);

    await type("Distance", "2");
    expect(preview()).toEqual(["-2 2 32 2", "32 2 32 -22", "32 -22 -2 -22", "-2 -22 -2 2"]);
    needs.getByText(
      "This sketch stays as it is and is saved, and the dashed outline is added as a new sketch on the same plane. The offset’s sizes are saved as numbers.",
    );
    await choose("Side", "Inside");
    expect(preview()).toEqual(["2 -2 28 -2", "28 -2 28 -18", "28 -18 2 -18", "2 -18 2 -2"]);
    await type("Distance", "10");
    needs.getByText(shrinks);
    expect(preview()).toEqual([]);
    expect(apply().disabled).toBe(true);

    // A saved rectangle stays a rectangle, so its offset can only be a sketch of its own.
    expect(needs.getByRole("option", { name: "Replace this outline", hidden: true })).toHaveProperty("disabled", true);
    needs.getByText("A saved sketch keeps its kind of outline, so this offset can only be added as a new sketch.");

    await type("Distance", "2");
    await choose("Side", "Outside");
    const run = spyOn(design, "run");
    await submit();
    await waitFor(() => expect(steps()).toHaveLength(2));
    await waitFor(() => expect(form("Offset") === null).toBe(true));
    // The rectangle had no changes to save, so the only command is the one that adds the offset.
    expect(run).toHaveBeenCalledTimes(1);
    expect(steps()[0]?.input).toEqual(plate);
    expect(steps()[1]).toMatchObject({
      type: "sketch",
      name: "Sketch 1",
      input: {
        shape: "path",
        plane: "xy",
        x: "-2 mm",
        y: "-2 mm",
        segments: [
          { kind: "line", id: "front", length: "34 mm", angle: "0 deg" },
          { kind: "line", id: "right", length: "24 mm", angle: "90 deg" },
          { kind: "line", id: "back", length: "34 mm", angle: "180 deg" },
          { kind: "line", id: "left", length: "24 mm", angle: "-90 deg" },
        ],
        close: "segment_1",
      },
    });
    design.undo();
    await waitFor(() => expect(steps()).toHaveLength(1));
    expect(steps()[0]?.input).toEqual(plate);
  } finally {
    design.close();
  }
});

test("a new circle is replaced by its offset, then kept while another offset is added beside it", {
  timeout: 15_000,
}, async () => {
  const { design, editor, needs, button, press, form, submit, type, chosen, choose, rings, apply, steps } =
    await mount();
  try {
    await press("Sketch");
    await press("XY");
    await submit("Choose a sketch plane");
    await press("Circle");
    // A sketch with no usable outline yet has nothing to offset.
    expect(button("Offset")).toBeUndefined();
    await type("Diameter", "24");
    await press("Offset");
    await type("Distance", "3");
    expect(rings()).toEqual(["0 0 15"]);
    await choose("Side", "Inside");
    expect(rings()).toEqual(["0 0 9"]);
    await type("Distance", "12");
    needs.getByText(shrinks);
    expect(apply().disabled).toBe(true);

    await type("Distance", "3");
    await choose("Result", "Replace this outline");
    expect(chosen("Result")).toBe("Replace this outline");
    needs.getByText(
      "The dashed outline takes the place of this one in the sketch. Nothing is saved until you finish the sketch. The offset’s sizes are saved as numbers.",
    );
    await submit();
    expect(form("Offset")).toBeNull();
    expect((needs.getByLabelText("Diameter") as HTMLInputElement).value).toBe("18 mm");
    await waitFor(() => expect(document.activeElement).toBe(editor.querySelector(".cad-sketch-offset")));
    expect(steps()).toHaveLength(0);

    await press("Offset");
    await type("Distance", "1");
    const run = spyOn(design, "run");
    await submit();
    await waitFor(() => expect(steps()).toHaveLength(2));
    await waitFor(() => expect(form("Offset") === null).toBe(true));
    expect(run).toHaveBeenCalledTimes(2);
    expect(steps().map(({ name, input }) => [name, input["shape"], input["diameter"]])).toEqual([
      ["Sketch 1", "circle", "18 mm"],
      ["Sketch 2", "circle", "20 mm"],
    ]);
  } finally {
    design.close();
  }
});

test("a new rectangle is replaced by its offset as a closed chain, which is saved when the sketch is finished", {
  timeout: 15_000,
}, async () => {
  const { press, form, submit, type, choose, ends, steps, design } = await mount();
  try {
    await press("Sketch");
    await press("XY");
    await submit("Choose a sketch plane");
    await type("Width", "30");
    await type("Height", "20");
    await press("Offset");
    await type("Distance", "5");
    await choose("Side", "Inside");
    await choose("Result", "Replace this outline");
    await submit();
    expect(form("Offset")).toBeNull();
    expect(form("Rectangle")).toBeNull();
    expect(ends('line[data-segment="front"]')).toEqual(["5 -5 25 -5"]);
    expect(ends('line[data-segment="left"]')).toEqual(["5 -15 5 -5"]);
    expect(steps()).toHaveLength(0);
    await press("Finish sketch");
    await waitFor(() => expect(steps()).toHaveLength(1));
    expect(steps()[0]?.input).toMatchObject({ shape: "path", x: "5 mm", y: "5 mm", close: "segment_1" });
  } finally {
    design.close();
  }
});

test("an open chain is offset through a place picked on the canvas, cancelled, and then replaced in place", {
  timeout: 15_000,
}, async () => {
  const cornered = { ...sketch(corner), parameters: [span] };
  const { design, editor, needs, press, form, submit, type, options, chosen, choose, pick, ends, preview, steps } =
    await mount(cornered);
  try {
    await press("Outline");
    await press("Offset");
    expect(options("Side")).toEqual([sides.left, sides.right]);
    await pick(5, -3);
    expect((needs.getByLabelText("Distance") as HTMLInputElement).value).toBe("3 mm");
    expect(chosen("Side")).toBe(sides.right);
    expect(preview()).toEqual(["0 3 13 3", "13 3 13 -10"]);
    await pick(5, 2);
    expect(chosen("Side")).toBe(sides.left);
    expect(preview()).toEqual(["0 -2 8 -2", "8 -2 8 -10"]);
    // A place on the outline itself gives no distance.
    await pick(5, 0);
    expect(preview()).toEqual(["0 -2 8 -2", "8 -2 8 -10"]);

    fireEvent.keyDown(needs.getByLabelText("Distance"), { key: "Escape" });
    await editor.updateComplete;
    expect(form("Offset")).toBeNull();
    expect(form("Line")).not.toBeNull();
    expect(ends('line[data-segment="line_1"]')).toEqual(["0 0 10 0"]);

    await press("Offset");
    await type("Distance", "2");
    await choose("Result", "Replace this outline");
    await submit();
    expect(form("Line")).not.toBeNull();
    expect(ends('line[data-segment="line_1"]')).toEqual(["0 -2 8 -2"]);
    expect(steps()[0]?.input).toEqual(corner);
    await press("Finish sketch");
    // The chain stays a chain of lines with the same names and guides. Its sizes are numbers now.
    await waitFor(() =>
      expect(steps()[0]?.input).toEqual({
        ...corner,
        y: "2 mm",
        segments: [
          { ...floor, length: "8 mm" },
          { ...wall, length: "8 mm" },
        ],
      }),
    );
    expect(steps()).toHaveLength(1);
    design.undo();
    await waitFor(() => expect(steps()[0]?.input).toEqual(corner));
  } finally {
    design.close();
  }
});

test("an outline with a Bézier curve says why it has no offset", { timeout: 15_000 }, async () => {
  const curve = {
    kind: "bezier",
    id: "curve_1",
    startHandleX: "3 mm",
    startHandleY: "5 mm",
    endHandleX: "7 mm",
    endHandleY: "5 mm",
    endX: "10 mm",
    endY: "0 mm",
  };
  const curved = await mount(sketch({ shape: "path", plane: "xy", x: "0 mm", y: "0 mm", segments: [curve] }));
  try {
    await curved.press("Outline");
    await curved.press("Offset");
    await curved.type("Distance", "1");
    curved.needs.getByText(
      "An outline with a Bézier curve can’t be offset, because the offset of a Bézier curve is not one itself.",
    );
    expect(curved.apply().disabled).toBe(true);
  } finally {
    curved.design.close();
  }
});

test("an offset that would cross itself is refused until the other side is chosen", { timeout: 15_000 }, async () => {
  const line = (id: string, length: number, angle: number) => ({ id, length: `${length} mm`, angle: `${angle} deg` });
  const coil = [line("a", 10, 0), line("b", 10, 90), line("c", 10, 180), line("d", 9, -90)];
  const coiled = await mount(sketch({ shape: "line", plane: "xy", x: "0 mm", y: "0 mm", segments: coil }));
  try {
    await coiled.press("Outline");
    await coiled.press("Offset");
    await coiled.type("Distance", "2");
    coiled.needs.getByText(
      "At this distance the offset would touch or cross itself. Use a smaller distance, or offset to the other side.",
    );
    expect(coiled.apply().disabled).toBe(true);
    await coiled.choose("Side", sides.right);
    expect(coiled.preview()).toHaveLength(4);
    expect(coiled.apply().disabled).toBe(false);
  } finally {
    coiled.design.close();
  }
});

test("a command that fails leaves the offset open with what happened, and a changed design is not offset", {
  timeout: 15_000,
}, async () => {
  const { design, needs, press, form, submit, type, steps } = await mount();
  try {
    await press("Sketch");
    await press("XY");
    await submit("Choose a sketch plane");
    await type("Width", "30");
    await type("Height", "20");
    await press("Offset");
    await type("Distance", "2");
    const real = design.run;
    const run = spyOn(design, "run").mockResolvedValueOnce(undefined);
    await submit();
    await waitFor(() =>
      needs.getByText("CAD couldn’t save this sketch, so the offset wasn’t added. Your changes are still here."),
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(form("Offset")).not.toBeNull();
    expect(steps()).toHaveLength(0);

    // The sketch is saved, and then the offset is refused.
    run.mockImplementationOnce(real).mockResolvedValueOnce(undefined);
    await submit();
    await waitFor(() => needs.getByText("CAD couldn’t add the offset as a new sketch."));
    expect(steps()).toHaveLength(1);
    const attempts = run.mock.calls.length;
    await submit();
    needs.getByText("The design changed or became read only. Cancel and reopen the sketch.");
    expect(run).toHaveBeenCalledTimes(attempts);
    await press("Cancel sketch");
    expect(form("Offset")).toBeNull();
  } finally {
    design.close();
  }
});

const side = (item: string, from: Flat, to: Flat) => ({ kind: "line", item, from, to }) as const;
const at = { plane: "xy", x: "9 mm", y: "9 mm" } as const;

test("an offset is written as a sketch that keeps names a path can use, its closing line and where it is", () => {
  const square = [
    side("frontSide", [0, 0], [4, 0]),
    side("rightSide", [4, 0], [4, 4]),
    side("backSide", [4, 4], [0, 4]),
    side("leftSide", [0, 4], [0, 0]),
  ];
  const face = { step: "s_block", item: "top" } as unknown as NonNullable<SketchInput["face"]>;
  const rectangle: SketchInput = {
    ...at,
    shape: "rectangle",
    width: "4 mm",
    height: "4 mm",
    face,
    construction: [guide],
  };
  expect(chainInput(rectangle, square, true, false)).toEqual({
    shape: "path",
    plane: "xy",
    face,
    x: "0 mm",
    y: "0 mm",
    segments: ["0", "90", "180", "-90"].map((angle, place) => ({
      kind: "line",
      id: `segment_${place + 1}`,
      length: "4 mm",
      angle: `${angle} deg`,
    })),
    close: "segment_5",
  });
  // Replacing keeps the sketch's guides, and a chain closed by its own line is closed by it again.
  const placement = { originX: "1 mm" } as unknown as NonNullable<SketchInput["placement"]>;
  const lines = square.map((line, place) => ({ ...line, item: place === 3 ? "shut" : `segment_${place + 2}` }));
  const chain: SketchInput = { ...at, shape: "line", segments: [], close: "shut", placement, construction: [guide] };
  expect(chainInput(chain, lines, true, true)).toEqual({
    shape: "line",
    plane: "xy",
    placement,
    construction: [guide],
    x: "0 mm",
    y: "0 mm",
    segments: [
      { id: "segment_2", length: "4 mm", angle: "0 deg" },
      { id: "segment_3", length: "4 mm", angle: "90 deg" },
      { id: "segment_4", length: "4 mm", angle: "180 deg" },
    ],
    close: "shut",
  });
  // A chain of lines with a rounded corner is no longer only lines, and a path that starts with an arc starts at its centre.
  const bend = arcCurve("round_1", [2, 2], 2, -90, 90);
  if (!bend) throw new Error("Expected an arc");
  const rounded = [bend, side("segment_1", [4, 2], [4, 6]), side("segment_1", [4, 6], [8, 6])];
  expect(shapeAfter(chain, rounded)).toBe("path");
  expect(shapeAfter(chain, lines)).toBe("line");
  expect(chainInput({ ...at, shape: "line", segments: [] }, rounded, false, false)).toEqual({
    shape: "path",
    plane: "xy",
    x: "2 mm",
    y: "2 mm",
    segments: [
      { kind: "arc", id: "round_1", radius: "2 mm", start: "-90 deg", sweep: "90 deg" },
      { kind: "line", id: "segment_1", length: "4 mm", angle: "90 deg" },
      { kind: "line", id: "segment_2", length: "4 mm", angle: "0 deg" },
    ],
  });
});
