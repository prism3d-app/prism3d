import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

const origin = { plane: "xy", x: "0 mm", y: "0 mm" };
const circle = { ...origin, shape: "circle", diameter: "span" };
const line = {
  ...origin,
  shape: "line",
  segments: [{ id: "base", length: "span", angle: "0 deg", axis: "horizontal", driving: "length" }],
};
const step = (id: string, name: string, input: Step["input"]): Step => ({
  type: "sketch",
  version: 16,
  id,
  name,
  input,
  madeBy: "person",
  enabled: true,
});
const target = { kind: "item", step: "s_base", item: "rim" };
const concentric = { kind: "concentric", item: "rim", target };

async function open(input: Step["input"], later: Step[] = []) {
  const design = new OpenDesign(
    "Bracket",
    {
      ...EMPTY_DESIGN,
      parameters: [{ id: "p_span", name: "span", kind: "length", value: "20 mm", note: "" }],
      steps: [step("s_base", "Ring", { ...circle, x: "8 mm", y: "12 mm" }), step("s_work", "Outline", input), ...later],
    },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  const view = within(editor);
  const button = (name: string) => view.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
  };
  const field = (label: string) => view.getByLabelText(label);
  const type = async (label: string, value: string) => {
    fireEvent.input(field(label), { target: { value } });
    await editor.updateComplete;
  };
  const submit = async () => {
    fireEvent.submit(view.getByRole("form", { name: "Move sketch", hidden: true }));
    await editor.updateComplete;
  };
  const canvas = () => view.getByRole("img", { name: "XY sketch canvas", hidden: true });
  const state = () => view.getByRole("form", { name: "Move sketch", hidden: true }).getAttribute("data-definition");
  const saved = () => design.shown.state.design.steps[1]?.input;
  await press("Outline");
  await press("Move");
  return { design, editor, view, press, field, button, type, submit, canvas, state, saved };
}

test("moving a reference cannot break a later tangent through a concentric link", async () => {
  const follower = step("s_next", "Follower", {
    ...circle,
    links: [{ ...concentric, target: { ...target, step: "s_work" } }],
  });
  const contact = step("s_last", "Contact", {
    ...line,
    links: [{ kind: "tangent", item: "base", target: { ...target, step: "s_next" }, side: "left" }],
  });
  const { design, type, view, button, saved, submit, press } = await open({ ...circle, x: "5 mm", y: "12 mm" }, [
    follower,
    contact,
  ]);
  try {
    expect(design.shown.failures.size).toBe(0);
    await type("Across", "24");
    expect(view.getByRole("alert", { hidden: true }).getAttribute("data-conflict")).toBe("s_last");
    expect(button("Apply move")).toHaveProperty("disabled", true);
    await type("Across", "3");
    await submit();
    await press("Finish sketch");
    await waitFor(() => expect(saved()?.["x"]).toBe("8 mm"));
    await waitFor(() => expect(design.shown.isBuilding).toBe(false));
    expect(design.shown.failures.size).toBe(0);
  } finally {
    design.close();
  }
});

test("the direct rectangle gesture also refuses to take a linked tangent past the edge", async () => {
  const input = { ...origin, shape: "rectangle", width: "20 mm", height: "10 mm", driving: "both" };
  const contact = step("s_last", "Contact", {
    ...circle,
    x: "4 mm",
    y: "12 mm",
    links: [{ kind: "tangent", item: "rim", target: { kind: "item", step: "s_work", item: "back" }, side: "right" }],
  });
  const { design, press, editor, view, canvas, field } = await open(input, [contact]);
  try {
    await press("Cancel");
    const sheet = canvas();
    sheet.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
    const capture = spyOn(sheet, "setPointerCapture").mockImplementation(() => undefined);
    const pointer = { pointerId: 1, button: 0, isPrimary: true, clientX: 135, clientY: 135 };
    try {
      fireEvent.pointerDown(sheet, pointer);
      fireEvent.pointerUp(sheet, { ...pointer, clientX: 215 });
      await editor.updateComplete;
    } finally {
      capture.mockRestore();
    }
    expect(view.getByRole("alert", { hidden: true })).toBeDefined();
    expect(field("Corner X")).toHaveProperty("value", "0 mm");
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("a chain with a named length previews the total offset; only Finish changes history", async () => {
  const { design, editor, press, field, canvas, type, submit, saved, state } = await open(line);
  try {
    expect(state()).toBe("translate");
    const edge = () => canvas().querySelector("line.cad-editor-sketch-outline");
    await type("Across", "3");
    await type("Up", "-4 mm");
    expect(edge()?.getAttribute("x2")).toBe("23");
    expect(edge()?.getAttribute("y1")).toBe("4");
    await press("Undo move");
    expect(edge()?.getAttribute("x2")).toBe("20");
    await type("Up", "7");
    fireEvent.keyDown(field("Up"), { key: "Escape" });
    await editor.updateComplete;
    expect(edge()?.getAttribute("y1")).toBe("0");
    await press("Move");
    await type("Across", "3");
    await submit();
    expect(design.shown.canUndo).toBe(false);
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toEqual({ ...line, x: "3 mm" }));
    design.undo();
    await waitFor(() => expect(saved()).toEqual(line));
  } finally {
    design.close();
  }
});

test("each drag starts at the last preview; capture loss cancels just that drag", async () => {
  const { design, editor, canvas, press, field, saved } = await open(circle);
  const sheet = canvas();
  sheet.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
  const capture = spyOn(sheet, "setPointerCapture").mockImplementation(() => undefined);
  const pointer = { pointerId: 5, isPrimary: true, button: 0, clientX: 135, clientY: 135 };
  const rim = () => sheet.querySelector(".cad-editor-sketch-outline");
  try {
    fireEvent.pointerDown(sheet, { ...pointer, clientX: 5, clientY: 5 });
    expect(capture).not.toHaveBeenCalled();
    fireEvent.pointerDown(sheet, pointer);
    fireEvent.pointerMove(sheet, { ...pointer, clientX: 155 });
    await editor.updateComplete;
    expect(rim()?.getAttribute("cx")).toBe("2");
    fireEvent.pointerUp(sheet, { ...pointer, clientX: 165 });
    await editor.updateComplete;
    fireEvent.pointerDown(sheet, { ...pointer, clientX: 165 });
    fireEvent.pointerMove(sheet, { ...pointer, clientX: 185 });
    await editor.updateComplete;
    expect(rim()?.getAttribute("cx")).toBe("5");
    fireEvent.pointerCancel(sheet, pointer);
    await editor.updateComplete;
    expect(rim()?.getAttribute("cx")).toBe("3");
    await press("Apply move");
    expect(field("Center X")).toHaveProperty("value", "3 mm");
    expect(field("Diameter")).toHaveProperty("value", "span");
    expect(saved()).toEqual(circle);
  } finally {
    capture.mockRestore();
    design.close();
  }
});

test("a circle with a fixed center and a named diameter refuses translation", async () => {
  const input = { ...circle, links: [concentric] };
  const { design, state, button, press, saved, canvas } = await open(input);
  try {
    expect(state()).toBe("defined");
    expect(button("Apply move")).toHaveProperty("disabled", true);
    expect(canvas().hasAttribute("data-movable")).toBe(false);
    await press("Cancel");
    expect(saved()).toEqual(input);
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("an endpoint link fixes position but an undriven direction can still change", async () => {
  const links = [{ kind: "touching", item: "base", point: "start", target, targetPoint: "center" }];
  const { design, state, button } = await open({
    ...line,
    links,
    segments: [{ id: "base", length: "10 mm", angle: "10 deg", driving: "length" }],
  });
  try {
    expect(state()).toBe("fixed");
    expect(button("Apply move")).toHaveProperty("disabled", true);
  } finally {
    design.close();
  }
});

test("a pinned U with a parallel gap, perpendicular connector and equal arms has no remaining freedom", async () => {
  const input = {
    ...line,
    segments: [
      ...line.segments,
      { id: "rise", length: "8 mm", angle: "80 deg" },
      { id: "back", length: "8 mm", angle: "170 deg" },
    ],
    relations: [
      { kind: "parallel", first: "base", second: "back" },
      { kind: "equal", first: "back", second: "base" },
      { kind: "distance", first: "base", second: "back", distance: "12 mm" },
      { kind: "perpendicular", first: "base", second: "rise" },
    ],
    links: [{ kind: "touching", item: "base", point: "start", target, targetPoint: "center" }],
  };
  const { design, state, button } = await open(input);
  try {
    expect(state()).toBe("defined");
    expect(button("Apply move")).toHaveProperty("disabled", true);
  } finally {
    design.close();
  }
});

test("a tangent slides along the segment but cannot be moved off the end", async () => {
  const input = { ...line, links: [{ kind: "tangent", item: "base", target, side: "left" }] };
  const { design, state, type, view, canvas, button, submit, press, saved } = await open(input);
  try {
    expect(state()).toBe("tangent");
    const constraints = view.getByRole("list", { name: "Position constraints", hidden: true });
    expect(within(constraints).getAllByRole("listitem", { hidden: true })).toHaveLength(1);
    expect(canvas().querySelector('[data-projection="offered"] circle')?.getAttribute("r")).toBe("10");
    await type("Up", "2");
    await type("Across", "2");
    expect(button("Apply move")).toHaveProperty("disabled", true);
    await press("Undo move");
    await type("Across", "12");
    expect(view.getByRole("alert", { hidden: true })).toBeDefined();
    expect(button("Apply move")).toHaveProperty("disabled", true);
    await submit();
    expect(saved()).toEqual(input);
    await type("Across", "2");
    const edge = canvas().querySelector("line.cad-editor-sketch-outline[data-preview]");
    expect(edge?.getAttribute("x1")).toBe("2");
    expect(edge?.getAttribute("y1")).toBe("-2");
    await submit();
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toMatchObject({ x: "2 mm", segments: line.segments, links: input.links }));
  } finally {
    design.close();
  }
});

test("a bad offset preserves the input, and one free direction can still move", async () => {
  const input = { ...circle, x: "span / 2" };
  const { design, state, view, button, type, submit, press, saved } = await open(input);
  try {
    expect(state()).toBe("up");
    await type("Up", "12 deg");
    expect(button("Apply move")).toHaveProperty("disabled", true);
    expect(view.getByRole("alert", { hidden: true })).toBeDefined();
    await type("Up", "5");
    await submit();
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toEqual({ ...input, y: "5 mm" }));
  } finally {
    design.close();
  }
});

test("an anchored rectangle needs both sizes before it is fully defined", async () => {
  const input = { ...origin, shape: "rectangle", width: "span", height: "10 mm", anchor: "origin", driving: "width" };
  const { design, state, press, field, editor } = await open(input);
  try {
    expect(state()).toBe("fixed");
    await press("Cancel");
    fireEvent.input(field("Height"), { target: { value: "12 mm" } });
    await editor.updateComplete;
    await press("Move");
    expect(state()).toBe("defined");
  } finally {
    design.close();
  }
});

test("an unsolved midpoint cannot be moved until the broken link is repaired", async () => {
  const input = { ...circle, links: [{ kind: "midpoint", item: "rim", point: "center", target }] };
  const { design, state, button } = await open(input);
  try {
    expect(state()).toBe("conflict");
    expect(button("Apply move")).toHaveProperty("disabled", true);
  } finally {
    design.close();
  }
});

test("a free direction on a moved plane is local to the sketch", async () => {
  const placement = { axis: "across", distance: "20 mm", angle: "15 deg" };
  const { design, state, field, type, submit, press, saved } = await open({ ...circle, placement, y: "span" });
  try {
    expect(state()).toBe("across");
    expect(field("Up")).toHaveProperty("disabled", true);
    await type("Across", "-5");
    await submit();
    await press("Finish sketch");
    await waitFor(() => expect(saved()).toMatchObject({ x: "-5 mm", y: "span", placement }));
  } finally {
    design.close();
  }
});

test("an open Bézier curve is draggable on its stroke, not anywhere in its bounds", async () => {
  const segment = {
    kind: "bezier",
    id: "bend",
    startHandleX: "0 mm",
    startHandleY: "10 mm",
    endHandleX: "10 mm",
    endHandleY: "10 mm",
    endX: "10 mm",
    endY: "0 mm",
  };
  const { design, editor, canvas, button } = await open({ ...origin, shape: "path", segments: [segment] });
  const sheet = canvas();
  sheet.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
  const capture = spyOn(sheet, "setPointerCapture").mockImplementation(() => undefined);
  const pointer = { pointerId: 6, isPrimary: true, button: 0, clientX: 135, clientY: 85 };
  try {
    fireEvent.pointerDown(sheet, { ...pointer, clientY: 205 });
    expect(capture).not.toHaveBeenCalled();
    fireEvent.pointerDown(sheet, pointer);
    expect(capture).toHaveBeenCalledWith(6);
    fireEvent.pointerUp(sheet, { ...pointer, clientX: 155 });
    await editor.updateComplete;
    expect(button("Apply move")).toHaveProperty("disabled", false);
  } finally {
    capture.mockRestore();
    design.close();
  }
});
