import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

const sketch = (input: Step["input"]): Design => ({
  ...EMPTY_DESIGN,
  steps: [{ id: "s_first", type: "sketch", version: 12, name: "Outline", enabled: true, madeBy: "person", input }],
});
const span = { id: "p_span", name: "span", kind: "length", value: "6 mm", note: "" } as const;
const post = { id: "post", startX: "10 mm", startY: "-2 mm", endX: "10 mm", endY: "10 mm" };
const rise = { id: "line_1", length: "6 mm", angle: "90 deg" };
const reach = { id: "line_2", length: "span", angle: "0 deg" };
/** From 4 mm along the X axis, up 6 mm and then across to a post that stands 10 mm along. */
const half = { shape: "line", plane: "xy", x: "4 mm", y: "0 mm", segments: [rise, reach], construction: [post] };
const plate = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "30 mm", height: "20 mm" };
const beside =
  "This sketch stays as it is and is saved, and the dashed outline is added as a new sketch on the same plane. The mirror image’s sizes are saved as numbers.";
const apart = "Neither end of this chain is on the mirror line, so the chain and its mirror image would not meet.";

async function mount(designValue: Design = EMPTY_DESIGN) {
  const design = new OpenDesign("Mirror", designValue, {}, () => {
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
  // During a build the old form can still be mounted. Compare a scalar so
  // Bun doesn't format the entire editor DOM on each unsuccessful attempt.
  const hasForm = (name: string) => needs.queryByRole("form", { name, hidden: true }) !== null;
  const submit = async (name = "Mirror") => {
    fireEvent.submit(needs.getByRole("form", { name, hidden: true }));
    await editor.updateComplete;
  };
  const type = async (name: string, value: string) => {
    fireEvent.input(needs.getByLabelText(name), { target: { value } });
    await editor.updateComplete;
  };
  const list = (name: string) => needs.getByLabelText(name) as HTMLSelectElement;
  const options = (name: string) => [...list(name).options].map((option) => option.textContent?.trim());
  // The test DOM reports no index for an option that was selected before it was attached, so ask the options.
  const chosen = (name: string) => [...list(name).options].find(({ selected }) => selected)?.textContent?.trim();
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
  const apply = () => button("Apply mirror") as HTMLButtonElement;
  const disabled = (name: string) => (needs.getByRole("option", { name, hidden: true }) as HTMLOptionElement).disabled;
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
    hasForm,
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
    disabled,
    steps,
  };
}

test("an open chain is mirrored across a line picked on the canvas and joined to its image, keeping what was drawn", {
  timeout: 15_000,
}, async () => {
  const {
    design,
    editor,
    needs,
    press,
    hasForm,
    submit,
    options,
    chosen,
    choose,
    pick,
    ends,
    preview,
    apply,
    disabled,
    steps,
  } = await mount({ ...sketch(half), parameters: [span] });
  try {
    await press("Outline");
    await press("Mirror");
    expect(hasForm("Mirror")).toBe(true);
    expect(hasForm("Line")).toBe(false);
    expect(document.activeElement?.id).toBe("cad-mirror-line");
    expect(options("Mirror line")).toEqual(["X axis", "Y axis", "Construction line 1", "Segment 1", "Segment 2"]);
    // Across the X axis to start with, as a sketch of its own. The mirror is drawn, and nothing has changed.
    expect(chosen("Mirror line")).toBe("X axis");
    expect(preview()).toEqual(["4 0 4 6", "4 6 10 6"]);
    expect(editor.querySelectorAll('g[data-projection="chosen"] line')).toHaveLength(1);
    needs.getByText(beside);
    expect(disabled("Join to this chain")).toBe(false);

    // Neither end is on the Y axis, so there is nothing to join there.
    await choose("Mirror line", "Y axis");
    expect(preview()).toEqual(["-4 0 -4 -6", "-4 -6 -10 -6"]);
    expect(disabled("Join to this chain")).toBe(true);
    needs.getByText(apart);

    // Open sheet chooses nothing; a place on the post chooses it, and a place on the axis chooses the axis.
    await pick(7, 3);
    expect(chosen("Mirror line")).toBe("Y axis");
    await pick(7, 0.1);
    expect(chosen("Mirror line")).toBe("X axis");
    await pick(10.1, 2);
    expect(chosen("Mirror line")).toBe("Construction line 1");
    expect(ends('g[data-projection="chosen"] line')).toEqual(["10 2 10 -10"]);
    expect(preview()).toEqual(["16 0 16 -6", "16 -6 10 -6"]);

    await choose("Result", "Join to this chain");
    // Only the image is dashed, drawn on from the end that is on the mirror.
    expect(preview()).toEqual(["10 -6 16 -6", "16 -6 16 0"]);
    needs.getByText(
      "The dashed part is added to this chain, and what you drew stays as it is. Nothing is saved until you finish the sketch.",
    );
    // A chain cannot be joined to an image that lies on top of it, or that it does not reach.
    await choose("Mirror line", "Segment 1");
    needs.getByText("This chain and its mirror image would touch or cross somewhere other than where they join.");
    expect(apply().disabled).toBe(true);
    await choose("Mirror line", "Y axis");
    needs.getByText(apart);
    expect(preview()).toEqual([]);

    fireEvent.keyDown(needs.getByLabelText("Mirror line"), { key: "Escape" });
    await editor.updateComplete;
    expect(hasForm("Mirror")).toBe(false);
    expect(hasForm("Line")).toBe(true);
    expect(editor.querySelectorAll("line[data-segment]")).toHaveLength(2);

    await press("Mirror");
    await choose("Mirror line", "Construction line 1");
    await choose("Result", "Join to this chain");
    await submit();
    expect(hasForm("Line")).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(editor.querySelector(".cad-sketch-mirror")));
    expect(ends('line[data-segment="mirror_line_2"]')).toEqual(["10 -6 16 -6"]);
    expect(ends('line[data-segment="mirror_line_1"]')).toEqual(["16 -6 16 0"]);
    expect(steps()[0]?.input).toEqual(half);
    await press("Finish sketch");
    // What was drawn keeps its names and its formula. The image has names of its own, and sizes that are numbers.
    const joined = {
      ...half,
      segments: [
        rise,
        reach,
        { id: "mirror_line_2", length: "6 mm", angle: "0 deg" },
        { id: "mirror_line_1", length: "6 mm", angle: "-90 deg" },
      ],
    };
    await waitFor(() => expect(steps()[0]?.input).toEqual(joined));
    await waitFor(() => expect(hasForm("Line")).toBe(false));
    // The saved chain opens again with all four segments.
    await press("Outline");
    expect(editor.querySelectorAll("line[data-segment]")).toHaveLength(4);
    await press("Cancel sketch");
    design.undo();
    await waitFor(() => expect(steps()[0]?.input).toEqual(half));
  } finally {
    design.close();
  }
});

test("a chain whose start is on the mirror has its image written before it", {
  timeout: 15_000,
}, async () => {
  const chain = await mount({ ...sketch(half), parameters: [span] });
  try {
    await chain.press("Outline");
    await chain.press("Mirror");
    await chain.choose("Result", "Join to this chain");
    expect(chain.preview()).toEqual(["10 6 4 6", "4 6 4 0"]);
    await chain.submit();
    await chain.press("Finish sketch");
    await waitFor(() =>
      expect(chain.steps()[0]?.input).toEqual({
        ...half,
        x: "10 mm",
        y: "-6 mm",
        segments: [
          { id: "mirror_line_2", length: "6 mm", angle: "180 deg" },
          { id: "mirror_line_1", length: "6 mm", angle: "90 deg" },
          rise,
          reach,
        ],
      }),
    );
  } finally {
    chain.design.close();
  }
});

test("a saved rectangle has no ends to join, and its image is added as a new sketch", { timeout: 15_000 }, async () => {
  const { design, needs, press, hasForm, submit, options, choose, preview, disabled, steps } = await mount(
    sketch(plate),
  );
  try {
    await press("Outline");
    await press("Mirror");
    expect(options("Mirror line")).toEqual(["X axis", "Y axis", "Segment 1", "Segment 2", "Segment 3", "Segment 4"]);
    expect(disabled("Join to this chain")).toBe(true);
    needs.getByText("Only an open chain of lines and curves can be joined to its mirror image.");
    await choose("Mirror line", "Y axis");
    expect(preview()).toEqual(["0 0 -30 0", "-30 0 -30 -20", "-30 -20 0 -20", "0 -20 0 0"]);
    const run = spyOn(design, "run");
    await submit();
    await waitFor(() => expect(steps()).toHaveLength(2));
    await waitFor(() => expect(hasForm("Mirror")).toBe(false));
    expect(run).toHaveBeenCalledTimes(1);
    expect(steps()[0]?.input).toEqual(plate);
    expect(steps()[1]).toMatchObject({
      name: "Sketch 1",
      input: {
        shape: "path",
        plane: "xy",
        x: "0 mm",
        y: "0 mm",
        segments: [
          { kind: "line", id: "front", length: "30 mm", angle: "180 deg" },
          { kind: "line", id: "right", length: "20 mm", angle: "90 deg" },
          { kind: "line", id: "back", length: "30 mm", angle: "0 deg" },
          { kind: "line", id: "left", length: "20 mm", angle: "-90 deg" },
        ],
        close: "segment_1",
      },
    });
    design.undo();
    await waitFor(() => expect(steps()).toHaveLength(1));
  } finally {
    design.close();
  }
});

const sweep = {
  kind: "bezier",
  id: "curve_1",
  startHandleX: "-8 mm",
  startHandleY: "3 mm",
  endHandleX: "-4 mm",
  endHandleY: "8 mm",
  endX: "0 mm",
  endY: "8 mm",
};
const base = { kind: "line", id: "base", length: "5 mm", angle: "180 deg" };
const leaf = { shape: "path", plane: "xy", x: "0 mm", y: "0 mm", segments: [base, sweep] };

test("a chain with both ends on the mirror closes with its image, Bézier curve included", {
  timeout: 15_000,
}, async () => {
  const { design, editor, needs, press, submit, choose, steps } = await mount(sketch(leaf));
  try {
    await press("Outline");
    await press("Mirror");
    await choose("Mirror line", "Y axis");
    expect(editor.querySelectorAll('g[data-projection="preview"] path')).toHaveLength(1);
    await choose("Result", "Join to this chain");
    needs.getByText(
      "The dashed part is added to this chain, and what you drew stays as it is. Both ends are on the mirror line, so the chain is closed. Nothing is saved until you finish the sketch.",
    );
    await submit();
    await press("Finish sketch");
    await waitFor(() =>
      expect(steps()[0]?.input).toEqual({
        ...leaf,
        segments: [
          base,
          sweep,
          {
            kind: "bezier",
            id: "mirror_curve_1",
            startHandleX: "4 mm",
            startHandleY: "8 mm",
            endHandleX: "8 mm",
            endHandleY: "3 mm",
            endX: "5 mm",
            endY: "0 mm",
          },
          { kind: "line", id: "mirror_base", length: "5 mm", angle: "180 deg" },
        ],
        close: "mirror_close",
      }),
    );
  } finally {
    design.close();
  }
});

test("a new circle is mirrored into a second sketch that keeps its diameter formula", {
  timeout: 15_000,
}, async () => {
  const { design, press, hasForm, submit, type, choose, rings, steps } = await mount({
    ...EMPTY_DESIGN,
    parameters: [span],
  });
  try {
    await press("Sketch");
    await press("XY");
    await submit("Choose a sketch plane");
    await press("Circle");
    await type("Center X", "5");
    await type("Diameter", "span * 4");
    await press("Mirror");
    await choose("Mirror line", "Y axis");
    expect(rings()).toEqual(["-5 0 12"]);
    const run = spyOn(design, "run");
    await submit();
    await waitFor(() => expect(steps()).toHaveLength(2));
    await waitFor(() => expect(hasForm("Mirror")).toBe(false));
    expect(run).toHaveBeenCalledTimes(2);
    // The image keeps the diameter's formula. Only its centre is a new number.
    expect(steps().map(({ name, input }) => [name, input["x"], input["diameter"]])).toEqual([
      ["Sketch 1", "5 mm", "span * 4"],
      ["Sketch 2", "-5 mm", "span * 4"],
    ]);
  } finally {
    design.close();
  }
});

test("a saved chain of lines is not joined to an image with rounded corners", { timeout: 15_000 }, async () => {
  const rounds = [{ after: "line_1", id: "round_1", radius: "1 mm" }];
  const rounded = await mount({ ...sketch({ ...half, rounds }), parameters: [span] });
  try {
    await rounded.press("Outline");
    await rounded.press("Mirror");
    expect(rounded.disabled("Join to this chain")).toBe(true);
    rounded.needs.getByText(
      "A saved chain of lines stays a chain of lines, so it can’t be joined to a mirror image with rounded corners.",
    );
  } finally {
    rounded.design.close();
  }
});

test("a mirror image that cannot be saved says so, and a changed design is not mirrored", {
  timeout: 15_000,
}, async () => {
  const { design, needs, press, hasForm, submit, type, steps } = await mount();
  try {
    await press("Sketch");
    await press("XY");
    await submit("Choose a sketch plane");
    await type("Width", "30");
    await type("Height", "20");
    await press("Mirror");
    const run = spyOn(design, "run").mockResolvedValueOnce(undefined);
    await submit();
    await waitFor(() =>
      needs.getByText("CAD couldn’t save this sketch, so the mirror image wasn’t added. Your changes are still here."),
    );
    expect(hasForm("Mirror")).toBe(true);
    expect(steps()).toHaveLength(0);
    run.mockRestore();
    await design.run({ type: "parameter.add", name: "gap", kind: "length", value: "12 mm" });
    await waitFor(() => expect(design.shown.state.design.parameters).toHaveLength(1));
    await submit();
    needs.getByText("The design changed or became read only. Cancel and reopen the sketch.");
    expect(steps()).toHaveLength(0);
  } finally {
    design.close();
  }
});
