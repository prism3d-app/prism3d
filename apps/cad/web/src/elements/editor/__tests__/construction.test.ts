import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { MAX_CONSTRUCTION_LINES } from "../../../sketch/construction";
import { pickPoint, placeLine, startConstruction } from "../construction-draft";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

async function mount(designValue = EMPTY_DESIGN) {
  const design = new OpenDesign("Construction lines", designValue, {}, () => {
    return new LocalWorker({ start: async () => new OtherEngine() });
  });
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  const needs = within(editor);
  const press = async (name: string) => {
    const button = [...editor.querySelectorAll("button")].find((node) => node.textContent?.trim() === name);
    if (!button) throw new Error(`Missing ${name} button`);
    fireEvent.click(button);
    await editor.updateComplete;
  };
  const type = async (name: string, value: string) => {
    fireEvent.input(needs.getByLabelText(name), { target: { value } });
    await editor.updateComplete;
  };
  const submit = async (name: string) => {
    fireEvent.submit(needs.getByRole("form", { name, hidden: true }));
    await editor.updateComplete;
  };
  const form = (name: string) => needs.queryByRole("form", { name, hidden: true });
  const value = (name: string) => (needs.getByLabelText(name) as HTMLInputElement).value;
  const guides = () =>
    [...editor.querySelectorAll("line[data-construction]")].map((line) =>
      ["data-construction", "x1", "y1", "x2", "y2"].map((name) => line.getAttribute(name)).join(" "),
    );
  const sheet = () => {
    const svg = editor.querySelector<SVGSVGElement>("svg.cad-editor-sketch-sheet");
    if (!svg) throw new Error("Missing the sketch canvas");
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 500 }) as DOMRect;
    return svg;
  };
  // The blank canvas is 120 × 100 mm around the origin, so five pixels are one millimetre.
  const at = (x: number, y: number) => ({ clientX: 300 + 5 * x, clientY: 250 - 5 * y });
  const pick = async (x: number, y: number) => {
    fireEvent.click(sheet(), at(x, y));
    await editor.updateComplete;
  };
  const hover = async (x: number, y: number) => {
    fireEvent.pointerMove(sheet(), at(x, y));
    await editor.updateComplete;
  };
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return { design, editor, needs, press, type, submit, form, value, guides, pick, hover };
}

const first = (design: OpenDesign) => design.shown.state.design.steps[0];

test("picked and typed construction lines preview, stay through a tool change, and save with the sketch", {
  timeout: 15_000,
}, async () => {
  const { design, editor, needs, press, type, submit, form, value, guides, pick, hover } = await mount();
  try {
    await press("Sketch");
    await submit("Choose a sketch plane");
    await press("Construction line");
    expect(form("Construction line")).not.toBeNull();
    expect(form("Rectangle")).toBeNull();

    await pick(-20, 10);
    expect([value("Start X"), value("Start Y"), value("End X")]).toEqual(["-20 mm", "10 mm", ""]);
    await hover(20, 10);
    const preview = editor.querySelector("line[data-preview]");
    expect(["x1", "y1", "x2", "y2"].map((name) => preview?.getAttribute(name))).toEqual(["-20", "-10", "20", "-10"]);
    expect(guides()).toEqual([]);
    await pick(20, 10);
    expect(guides()).toEqual(["construction_1 -20 -10 20 -10"]);
    expect(value("Start X")).toBe("");

    await type("Start X", "0");
    await type("Start Y", "-5");
    await type("End X", "0");
    await type("End Y", "-5");
    await submit("Construction line");
    expect(needs.getByRole("alert", { hidden: true }).textContent).toBe("Enter a start and an end that are apart.");
    await type("End Y", "25");
    expect(needs.queryByRole("alert", { hidden: true })).toBeNull();
    await submit("Construction line");
    expect(guides()).toEqual(["construction_1 -20 -10 20 -10", "construction_2 0 5 0 -25"]);

    await press("Done");
    expect(form("Rectangle")).not.toBeNull();
    expect(guides()).toHaveLength(2);
    await press("Circle");
    await press("Rectangle");
    expect(guides()).toHaveLength(2);
    await type("Width", "10");
    await type("Height", "4");
    await submit("Rectangle");
    await waitFor(() =>
      expect(first(design)).toMatchObject({
        type: "sketch",
        version: 16,
        input: {
          shape: "rectangle",
          width: "10 mm",
          construction: [
            { id: "construction_1", startX: "-20 mm", startY: "10 mm", endX: "20 mm", endY: "10 mm" },
            { id: "construction_2", startX: "0 mm", startY: "-5 mm", endX: "0 mm", endY: "25 mm" },
          ],
        },
      }),
    );
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));
    expect(design.drawing.bodies).toHaveLength(0);
  } finally {
    design.close();
  }
});

const early: Step = {
  id: "s_early",
  type: "sketch",
  version: 8,
  name: "Sketch 1",
  enabled: true,
  madeBy: "person",
  input: { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" },
};
const axis = { id: "construction_1", startX: "5 mm", startY: "-2 mm", endX: "5 mm", endY: "6 mm" };
const guided: Step = { ...early, version: 11, input: { ...early.input, construction: [axis] } };

test("a reopened sketch edits and removes its construction lines, and Escape keeps what was placed", {
  timeout: 15_000,
}, async () => {
  const { design, editor, press, type, submit, form, value, guides } = await mount({
    ...EMPTY_DESIGN,
    steps: [guided],
  });
  try {
    await press("Sketch 1");
    expect(guides()).toEqual(["construction_1 5 2 5 -6"]);
    await press("Construction line");
    await press("Edit construction line 1");
    expect([value("Start X"), value("Start Y"), value("End X"), value("End Y")]).toEqual([
      "5 mm",
      "-2 mm",
      "5 mm",
      "6 mm",
    ]);
    expect(guides()).toEqual([]);
    await type("End X", "9");
    await submit("Construction line");
    expect(guides()).toEqual(["construction_1 5 2 9 -6"]);

    await type("Start X", "1");
    fireEvent.keyDown(editor.querySelector("#cad-construction-startX") as Element, { key: "Escape" });
    await editor.updateComplete;
    expect(form("Construction line")).not.toBeNull();
    expect(value("Start X")).toBe("");
    fireEvent.keyDown(editor.querySelector("#cad-construction-startX") as Element, { key: "Escape" });
    await editor.updateComplete;
    expect(form("Construction line")).toBeNull();
    expect(guides()).toEqual(["construction_1 5 2 9 -6"]);
    await submit("Rectangle");
    await waitFor(() => expect(first(design)?.input).toMatchObject({ construction: [{ ...axis, endX: "9 mm" }] }));
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));
    await waitFor(() => expect(design.shown.isBuilding).toBe(false));

    await press("Sketch 1");
    await press("Construction line");
    await press("Edit construction line 1");
    await press("Remove construction line");
    expect(guides()).toEqual([]);
    await press("Done");
    await submit("Rectangle");
    await waitFor(() => expect(first(design)?.input).not.toHaveProperty("construction"));
    expect(first(design)).toMatchObject({ id: "s_early", version: 11, input: early.input });
  } finally {
    design.close();
  }
});

test("an earlier sketch upgrades when it saves a construction line, and undo restores it", {
  timeout: 15_000,
}, async () => {
  const { design, press, type, submit, form } = await mount({ ...EMPTY_DESIGN, steps: [early] });
  try {
    await press("Sketch 1");
    await press("Construction line");
    for (const [name, text] of [
      ["Start X", "5"],
      ["Start Y", "-2"],
      ["End X", "5"],
      ["End Y", "6"],
    ] as const)
      await type(name, text);
    await submit("Construction line");
    await press("Done");
    await submit("Rectangle");
    await waitFor(() => expect(first(design)).toEqual(guided));
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));
    design.undo();
    await waitFor(() => expect(first(design)).toEqual(early));
  } finally {
    design.close();
  }
});

test("a sketch stops taking construction lines at its limit, and a pending sketch offers none", {
  timeout: 15_000,
}, async () => {
  const { design, press, submit } = await mount();
  try {
    await press("Sketch");
    await submit("Choose a sketch plane");
    const base = design.shown.state;
    const drawing = {
      phase: "draw",
      open: design,
      base,
      area: [-60, -50, 120, 100],
      input: { shape: "rectangle", plane: "xy", x: "0", y: "0", width: "", height: "" },
    } as const;
    expect(startConstruction({ ...drawing, pending: true })).toBeUndefined();
    let mode = startConstruction(drawing);
    if (!mode) throw new Error("Expected the construction mode");
    for (let at = 0; at < MAX_CONSTRUCTION_LINES; at++) {
      mode = pickPoint(pickPoint(mode, [at, 0]), [at, 10]);
    }
    expect(mode.lines).toHaveLength(MAX_CONSTRUCTION_LINES);
    const fields = { startX: "1", startY: "1", endX: "2", endY: "2" };
    const refused = placeLine({ ...mode, fields });
    expect(refused.lines).toHaveLength(MAX_CONSTRUCTION_LINES);
    expect(refused.issue).toBe("This sketch already has as many construction lines as it can keep.");
  } finally {
    design.close();
  }
});
