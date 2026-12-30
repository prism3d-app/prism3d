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
const circle = { ...base, shape: "circle", diameter: "10 mm" };
const rim = { kind: "item", step: "s_fixed", item: "rim" };
const line = {
  ...base,
  shape: "line",
  x: "-10 mm",
  y: "-8 mm",
  segments: [{ id: "foot", length: "20 mm", angle: "0 deg", driving: "both" }],
};
const axis = { id: "guide", startX: "2 mm", endX: "2 mm", startY: "0 mm", endY: "12 mm" };
const link = { kind: "concentric", item: "rim", target: rim };
const step = (id: string, name: string, input: Step["input"], version = 15): Step => ({
  type: "sketch",
  id,
  name,
  input,
  version,
  enabled: true,
  madeBy: "person",
});

async function open(input: Step["input"], fixed: Step["input"] = circle, version = 15) {
  const steps = [
    step("s_fixed", "Reference", fixed),
    step("s_wrong", "Other plane", { ...circle, plane: "xz" }),
    step("s_inactive", "Inactive", circle),
    step("s_work", "Moving", input, version),
    step("s_late", "Too late", circle),
  ];
  const design = new OpenDesign(
    "Bracket",
    { ...EMPTY_DESIGN, steps: steps.map((s) => (s.id === "s_inactive" ? { ...s, enabled: false } : s)) },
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
  const field = (name: string) => view.getByLabelText(name);
  const choose = async (name: string, value: string) => {
    fireEvent.change(field(name), { target: { value } });
    await editor.updateComplete;
  };
  const apply = async () => {
    fireEvent.submit(view.getByRole("form", { name: "Other constraints", hidden: true }));
    await editor.updateComplete;
  };
  const finish = async () => {
    await press("Finish sketch");
    await waitFor(() =>
      expect(view.queryByRole("button", { name: "Finish sketch", hidden: true }) === null).toBe(true),
    );
  };
  const saved = () => design.shown.state.design.steps[3];
  const preview = () => editor.querySelector('[data-projection="preview"] > *');
  await press("Moving");
  await press("Other constraints");
  return { design, editor, view, button, field, choose, press, apply, finish, saved, preview };
}

test("concentric preview cancels; the center then follows an earlier circle but not its radius", async () => {
  const input = { ...circle, x: "12 mm", diameter: "6 mm" };
  const { design, editor, field, choose, press, apply, saved, preview, finish } = await open(input);
  try {
    await choose("Relation", "Concentric");
    expect(field("Fixed geometry")).toHaveProperty("value", "Reference · Circle");
    expect(within(field("Fixed geometry")).getAllByRole("option", { hidden: true })).toHaveLength(1);
    expect(preview()?.getAttribute("cx")).toBe("0");
    expect(preview()?.getAttribute("r")).toBe("3");
    fireEvent.keyDown(field("Relation"), { key: "Escape" });
    await editor.updateComplete;
    expect(preview()).toBeNull();
    expect(saved()?.input).toEqual(input);
    await press("Other constraints");
    await choose("Relation", "Concentric");
    await apply();
    expect(field("Center X")).toHaveProperty("disabled", true);
    expect(field("Diameter")).toHaveProperty("disabled", false);
    expect(design.shown.canUndo).toBe(false);
    await finish();
    expect(saved()).toMatchObject({ version: 16, input: { ...input, links: [link] } });
    await press("Moving");
    await press("Other constraints");
    expect(field("Relation")).toHaveProperty("value", "Concentric");
    expect(editor.querySelector('[role="alert"]')).toBeNull();
    expect(preview()).toBeNull();
    await press("Remove Concentric");
    await finish();
    expect(saved()?.input).toEqual(input);
    design.undo();
    await waitFor(() => expect(saved()?.input["links"]).toEqual([link]));
  } finally {
    design.close();
  }
});

test("a tangent saves the contact side and leaves the line dimensions intact", async () => {
  const { design, choose, apply, finish, saved, preview } = await open(line);
  try {
    await choose("Relation", "Tangent");
    expect(preview()?.getAttribute("y1")).toBe("5");
    await apply();
    await finish();
    expect(saved()?.input).toEqual({ ...line, links: [{ kind: "tangent", item: "foot", target: rim, side: "left" }] });
  } finally {
    design.close();
  }
});

test("a failed target can be removed without any geometry to pick", async () => {
  const input = { ...circle, diameter: "8 mm", x: "24 mm" };
  const { design, press, finish, saved, view } = await open({ ...input, links: [link] }, line, 16);
  try {
    expect(design.shown.failures.has("s_work")).toBe(true);
    expect(view.queryByLabelText("Moving geometry")).toBeNull();
    await press("Remove Concentric");
    await finish();
    await waitFor(() => expect(design.shown.failures.size).toBe(0));
    expect(saved()?.input).toEqual(input);
  } finally {
    design.close();
  }
});

test("equal radius leaves the center free and shows the actual size instead of an editable seed", async () => {
  const input = { ...circle, x: "20 mm", diameter: "6 mm" };
  const { design, field, press, choose, apply, finish, saved, view } = await open(input);
  try {
    await choose("Relation", "Equal radius");
    await apply();
    expect(field("Center X")).toHaveProperty("disabled", false);
    expect(field("Diameter")).toHaveProperty("value", "10 mm");
    expect(field("Diameter")).toHaveProperty("disabled", true);
    expect(view.queryByRole("button", { name: "Dimension", hidden: true })).toBeNull();
    await press("Other constraints");
    await choose("Relation", "Concentric");
    await apply();
    expect(field("Center X")).toHaveProperty("value", "0 mm");
    await press("Other constraints");
    await press("Remove Equal radius");
    expect(field("Diameter")).toHaveProperty("value", "6 mm");
    await finish();
    expect(saved()?.input["links"]).toEqual([link]);
  } finally {
    design.close();
  }
});

test("do not choose between two tangent sides or apply an ambiguous canvas pick", async () => {
  const { design, editor, choose, apply, saved, view, press } = await open({ ...line, y: "0 mm" });
  try {
    await choose("Relation", "Tangent");
    await apply();
    expect(view.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("constraint");
    const canvas = view.getByRole("img", { hidden: true, name: "XY sketch canvas" });
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 270, 270);
    fireEvent.click(canvas, { clientX: 15, clientY: 15 });
    await editor.updateComplete;
    expect(view.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("pick");
    await press("Keep selection");
    expect(view.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("constraint");
    await press("Cancel");
    expect(saved()?.input["links"]).toBeUndefined();
  } finally {
    design.close();
  }
});

test.each(["Touching", "Midpoint", "Symmetric"])("%s uses the selected points, segment and axis IDs", async (name) => {
  const input = { ...line, y: "4 mm", construction: [axis, { ...axis, id: "other", endX: "8 mm" }] };
  const { design, choose, field, preview, apply, finish, saved } = await open(input, line);
  try {
    await choose("Relation", name);
    await choose("Moving geometry", "Line 1 end");
    if (name === "Symmetric") await choose("Construction axis", "Construction line 1");
    if (name !== "Midpoint") await choose("Fixed geometry", "Reference · Line 1 start");
    expect(field("Moving geometry")).toHaveProperty("value", "Line 1 end");
    expect(preview()?.getAttribute("x2")).toBe(name === "Midpoint" ? "0" : name === "Symmetric" ? "14" : "-10");
    await apply();
    await finish();
    expect(saved()?.input["links"]).toEqual([
      {
        kind: name.toLowerCase(),
        item: "foot",
        point: "end",
        target: { ...rim, item: "foot" },
        ...(name !== "Midpoint" && { targetPoint: "start" }),
        ...(name === "Symmetric" && { axis: "guide" }),
      },
    ]);
  } finally {
    design.close();
  }
});

test("a conflicting tangent identifies the retained circle link and leaves it removable", async () => {
  const input = { ...circle, x: "12 mm", links: [link] };
  const { design, choose, apply, view, press, finish, saved } = await open(input, circle, 16);
  try {
    await choose("Relation", "Tangent");
    await apply();
    expect(view.getByRole("alert", { hidden: true }).getAttribute("data-error")).toBe("constraint");
    expect(view.getByRole("button", { name: "Apply tangent", hidden: true })).toHaveProperty("disabled", true);
    await press("Remove Concentric");
    await finish();
    expect(saved()?.input["links"]).toBeUndefined();
  } finally {
    design.close();
  }
});

test("equal radius updates an arc without replacing its seed, center or sweep", async () => {
  const arc = { kind: "arc", id: "bend", radius: "2 mm", start: "0 deg", sweep: "90 deg" };
  const input = { ...base, shape: "path", x: "12 mm", segments: [arc] };
  const { design, choose, apply, press, field, view, finish, saved } = await open(input);
  try {
    await choose("Relation", "Equal radius");
    await apply();
    expect(view.queryByRole("button", { name: "Dimension", hidden: true })).toBeNull();
    await press("Edit arc 1");
    expect(field("Radius")).toHaveProperty("disabled", true);
    expect(field("Radius")).toHaveProperty("value", "5 mm");
    expect(field("Center X")).toHaveProperty("disabled", false);
    await press("Cancel");
    await finish();
    expect(saved()?.input).toEqual({ ...input, links: [{ kind: "equalRadius", item: "bend", target: rim }] });
  } finally {
    design.close();
  }
});

test("symmetry needs an axis and keeps it referenced until the constraint is removed", async () => {
  const { design, choose, press, view, apply, button } = await open({ ...circle, x: "12 mm" });
  try {
    await choose("Relation", "Symmetric");
    expect(button("Apply symmetric")).toHaveProperty("disabled", true);
    await press("Cancel");
    await press("Construction line");
    const form = within(view.getByRole("form", { name: "Construction line", hidden: true }));
    for (const [name, value] of Object.entries({ "Start X": "2", "Start Y": "0", "End X": "2", "End Y": "12" }))
      fireEvent.input(form.getByLabelText(name), { target: { value } });
    fireEvent.submit(view.getByRole("form", { name: "Construction line", hidden: true }));
    await press("Done");
    await press("Other constraints");
    await choose("Relation", "Symmetric");
    await apply();
    await press("Construction line");
    await press("Edit construction line 1");
    await press("Remove construction line");
    expect(view.getByRole("alert", { hidden: true })).toBeDefined();
    expect(button("Edit construction line 1")).toHaveProperty("disabled", false);
  } finally {
    design.close();
  }
});
