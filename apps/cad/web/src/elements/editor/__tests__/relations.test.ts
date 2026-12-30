import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);
afterEach(() => document.body.replaceChildren());

const base = { plane: "xy", x: "0 mm", y: "0 mm" };
const rectangle = { ...base, shape: "rectangle", width: "48 mm", height: "28 mm", anchor: "origin" };
const first = { id: "base", length: "20 mm", angle: "0 deg", axis: "horizontal" };
const turn = { id: "rise", length: "15 mm", angle: "90 deg" };
const last = { id: "back", length: "8 mm", angle: "180 deg" };
const chain = { ...base, shape: "line", segments: [first, turn, last] };

async function open(input: Step["input"], version = 14, constraints = true) {
  const step: Step = { type: "sketch", id: "s_base", version, name: "Outline", enabled: true, madeBy: "person", input };
  const design = new OpenDesign(
    "Plate",
    {
      ...EMPTY_DESIGN,
      parameters: [
        { id: "p_rise", name: "rise", kind: "length", value: "10 mm", note: "" },
        { id: "p_turn", name: "turn", kind: "angle", value: "60 deg", note: "" },
      ],
      steps: [step],
    },
    {},
    () => new LocalWorker({ start: async () => new OtherEngine() }),
  );
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  const view = within(editor);
  const field = (label: string) => view.getByLabelText(label);
  const button = (name: string) => view.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await editor.updateComplete;
  };
  const change = async (label: string, value: string) => {
    const target = field(label);
    const send = target instanceof HTMLSelectElement ? fireEvent.change : fireEvent.input;
    send(target, { target: { value } });
    await editor.updateComplete;
  };
  const back = async (target: HTMLElement) => {
    fireEvent.keyDown(target, { key: "Escape" });
    await editor.updateComplete;
  };
  const saved = () => design.shown.state.design.steps[0];
  const finish = async () => {
    await press("Finish sketch");
    await waitFor(() =>
      expect(view.queryByRole("button", { name: "Finish sketch", hidden: true }) === null).toBe(true),
    );
  };
  const alert = () => view.getByRole("alert", { hidden: true });
  await press("Outline");
  if (constraints) await press("Constraints");
  return { design, view, editor, field, button, press, change, back, saved, finish, alert };
}

test("the unequal driven rectangle names both sizes on refusal and keeps the old sketch", async () => {
  const input = { ...rectangle, driving: "both" };
  const { design, alert, field, press, saved } = await open(input);
  try {
    await press("Make sides equal");
    expect(alert().getAttribute("data-conflict")).toBe("equal");
    const sizes = within(alert()).getAllByRole("listitem", { hidden: true });
    expect(sizes.map((node) => node.textContent?.trim())).toEqual(["Width · 48 mm", "Height · 28 mm"]);
    await press("Keep dimensions");
    expect(field("Width")).toHaveProperty("value", "48 mm");
    expect(field("Height")).toHaveProperty("value", "28 mm");
    expect(saved()?.input).toEqual(input);
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("equal sides follow the driven height and release without a jump", async () => {
  const { design, field, press, change, saved, finish } = await open({ ...rectangle, driving: "height" });
  try {
    await press("Make sides equal");
    expect(field("Width")).toHaveProperty("value", "28 mm");
    await change("Width", "rise");
    expect(field("Height")).toHaveProperty("value", "rise");
    await finish();
    expect(saved()).toMatchObject({
      version: 15,
      input: { equalSides: "height", width: "rise", height: "rise", driving: "height" },
    });
    await press("Outline");
    await press("Constraints");
    await press("Remove Equal sides");
    await change("Height", "18");
    await finish();
    expect(saved()?.input["equalSides"]).toBeUndefined();
    expect(saved()?.input).toMatchObject({ width: "10 mm", height: "18 mm" });
  } finally {
    design.close();
  }
});

test("opposite rectangle sides use the other extent for a named parallel distance", async () => {
  const { design, change, press, button, saved, finish } = await open(rectangle);
  try {
    await change("Second edge", "Top edge");
    await press("Distance");
    await press("Link named size");
    expect(button("turn · angle")).toHaveProperty("disabled", true);
    await press("rise · 10 mm");
    await press("Set distance");
    await finish();
    expect(saved()?.input).toMatchObject({ width: "48 mm", height: "rise", driving: "height" });
  } finally {
    design.close();
  }
});

test("changing the gap on an equal rectangle changes both sides and keeps its anchor", async () => {
  const { design, press, field, change, finish, saved } = await open(rectangle);
  try {
    await press("Make sides equal");
    expect(field("Height")).toHaveProperty("value", "48 mm");
    await press("Constraints");
    await change("First edge", "Left edge");
    await press("Distance");
    expect(field("Distance")).toHaveProperty("value", "48 mm");
    await change("Distance", "30");
    await press("Set distance");
    await finish();
    expect(saved()?.input).toMatchObject({
      anchor: "origin",
      equalSides: "width",
      width: "30 mm",
      height: "30 mm",
      driving: "width",
    });
  } finally {
    design.close();
  }
});

test("a nonparallel equal pair persists by ID and removing it keeps the resolved length", async () => {
  const { design, press, saved, finish, field, editor, view } = await open(chain);
  try {
    const canvas = view.getByRole("img", { name: "XY sketch canvas", hidden: true });
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
    // Fit spans 27 mm centered on (10, 7.5), at 10 px/mm.
    fireEvent.click(canvas, { clientX: 135, clientY: 210 });
    fireEvent.click(canvas, { clientX: 235, clientY: 135 });
    await editor.updateComplete;
    expect(field("Second edge")).toHaveProperty("value", "Line 2");
    await press("Equal length");
    await finish();
    expect(saved()).toMatchObject({
      version: 15,
      input: { relations: [{ first: "base", second: "rise", kind: "equal" }] },
    });
    await press("Outline");
    await press("Constraints");
    await press("Remove Equal length from Line 1 and Line 2");
    await finish();
    expect(saved()?.input["relations"]).toBeUndefined();
    expect(saved()?.input["segments"]).toEqual([first, { ...turn, length: "20 mm" }, last]);
  } finally {
    design.close();
  }
});

test("a named included angle previews, can be cancelled, and then applies as a single edit", async () => {
  const { design, press, change, field, button, back, saved, finish, alert } = await open(chain);
  try {
    await press("Angle");
    await change("Angle", "0");
    await press("Set angle");
    expect(alert().getAttribute("data-error")).toBe("invalid-relation");
    await change("Angle", "45");
    await press("Link named size");
    expect(button("rise · length")).toHaveProperty("disabled", true);
    await back(button("turn · 60°"));
    expect(field("Angle")).toHaveProperty("value", "45");
    await back(field("Angle"));
    expect(saved()?.input).toEqual(chain);
    await press("Angle");
    await press("Link named size");
    await press("turn · 60°");
    await press("Set angle");
    await finish();
    expect(saved()?.input["relations"]).toEqual([{ first: "base", second: "rise", kind: "angle", angle: "turn" }]);
    design.undo();
    await waitFor(() => expect(saved()?.input).toEqual(chain));
  } finally {
    design.close();
  }
});

test("a parallel distance keeps its expression on reopening and can be edited in place", async () => {
  const { design, press, change, saved, finish, field } = await open(chain);
  try {
    await change("Second edge", "Line 3");
    await press("Distance");
    await change("Distance", "rise");
    await press("Set distance");
    await finish();
    await press("Outline");
    await press("Constraints");
    await change("Second edge", "Line 3");
    await press("Distance");
    expect(field("Distance")).toHaveProperty("value", "rise");
    await change("Distance", "8");
    await press("Set distance");
    await finish();
    expect(saved()?.input["relations"]).toEqual([
      { first: "base", second: "back", kind: "distance", distance: "8 mm" },
    ]);
  } finally {
    design.close();
  }
});

test("opposing axis requirements refuse a parallel relation without changing a line", async () => {
  const input = { ...chain, segments: [first, { ...turn, axis: "vertical" }] };
  const { design, press, alert, saved, back, button } = await open(input);
  try {
    await press("Parallel");
    expect(alert().getAttribute("data-conflict")).toBe("parallel");
    await back(button("Keep dimensions"));
    expect(saved()?.input).toEqual(input);
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("two free lengths stay independent when their lines become perpendicular", async () => {
  const diagonal = { ...turn, angle: "30 deg" };
  const input = { ...chain, segments: [first, diagonal] };
  const { design, press, saved, finish } = await open(input);
  try {
    await press("Perpendicular");
    await finish();
    expect(saved()?.input).toEqual({ ...input, relations: [{ kind: "perpendicular", first: "base", second: "rise" }] });
  } finally {
    design.close();
  }
});

test.each(["line", "path"])(
  "a broken saved gap on a %s can be removed without losing its driving connector",
  async (shape) => {
    const lines = [first, { ...turn, driving: "length" }, last];
    const segments = shape === "line" ? lines : lines.map((line) => ({ ...line, kind: "line" }));
    const relations = [{ kind: "distance", first: "base", second: "back", distance: "rise" }];
    const { design, press, finish, saved, alert } = await open({ ...base, shape, segments, relations }, 15, false);
    try {
      expect(alert().getAttribute("data-error")).toBe("unsolved-relations");
      await press("Remove Distance from Line 1 and Line 3");
      await finish();
      expect(saved()?.input).toEqual({ ...base, shape, segments });
      await waitFor(() => expect(design.shown.failures.size).toBe(0));
    } finally {
      design.close();
    }
  },
);

test("a conflicting angle identifies the prior perpendicular relation and can be corrected", async () => {
  const perpendicular = { first: "base", second: "rise", kind: "perpendicular" };
  const { design, press, change, alert, saved, field, back } = await open({ ...chain, relations: [perpendicular] }, 15);
  try {
    await press("Parallel");
    expect(within(alert()).getAllByRole("listitem", { hidden: true })).toHaveLength(3);
    await press("Keep dimensions");
    await press("Constraints");
    await press("Angle");
    await change("Angle", "30 deg");
    await press("Set angle");
    expect(field("Angle").getAttribute("aria-invalid")).toBe("true");
    expect(alert().getAttribute("data-error")).toBe("invalid-relation");
    await back(field("Angle"));
    await press("Remove Perpendicular from Line 1 and Line 2");
    expect(saved()?.input["relations"]).toEqual([perpendicular]);
    expect(design.shown.canUndo).toBe(false);
  } finally {
    design.close();
  }
});

test("changing a pair swaps duplicate selections, and an existing angle opens with its source", async () => {
  const relation = { kind: "angle", first: "base", second: "rise", angle: "turn" };
  const { design, press, change, field, finish, saved, back } = await open({ ...chain, relations: [relation] }, 15);
  try {
    await change("First edge", "Line 2");
    expect(field("Second edge")).toHaveProperty("value", "Line 1");
    await press("Angle");
    expect(field("Angle")).toHaveProperty("value", "turn");
    await change("Angle", "75");
    await press("Set angle");
    await finish();
    expect(saved()?.input["relations"]).toEqual([{ ...relation, angle: "75 deg" }]);
    await press("Outline");
    await press("Constraints");
    await back(field("First edge"));
    expect(saved()?.input["relations"]).toHaveLength(1);
  } finally {
    design.close();
  }
});

test("removing a mixed-path relation leaves unrelated formulas and arcs untouched", async () => {
  const arc = { kind: "arc", id: "bend", radius: "2 mm", start: "-90 deg", sweep: "90 deg" };
  const segments = [
    { ...first, kind: "line", length: "rise * 2", driving: "length" },
    { ...turn, kind: "line" },
    arc,
    { ...last, kind: "line", angle: "turn * 6", length: "rise" },
  ] as const;
  const relations = [{ first: "base", second: "rise", kind: "equal" }];
  const { design, press, finish, saved, change, button } = await open(
    { ...base, shape: "path", segments, relations },
    15,
  );
  try {
    await change("Second edge", "Line 4");
    expect(button("Distance")).toHaveProperty("disabled", true);
    await press("Remove Equal length from Line 1 and Line 2");
    await finish();
    expect(saved()?.input["segments"]).toEqual([segments[0], { ...segments[1], length: "20 mm" }, arc, segments[3]]);
  } finally {
    design.close();
  }
});
