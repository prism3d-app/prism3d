import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { type Design, EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { MAX_PROJECTIONS } from "../../../sketch/projection";
import { element } from "../editor";
import { projectChosen, startProjection } from "../projection-draft";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

const step = (id: string, type: string, version: number, name: string, input: Step["input"]): Step => ({
  id,
  type,
  version,
  name,
  enabled: true,
  madeBy: "person",
  input,
});
const rectangle = { shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "30 mm", height: "20 mm" };
const base = step("s_base", "sketch", 2, "Base", rectangle);
const plate = step("s_plate", "extrude", 1, "Plate", { profile: { kind: "step", step: "s_base" }, distance: "10 mm" });
const model: Design = { ...EMPTY_DESIGN, steps: [base, plate] };

async function mount(designValue = model, bodies = 1) {
  const design = new OpenDesign("Projections", designValue, {}, () => {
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
  const edges = () => editor.querySelector<HTMLSelectElement>("#cad-projection-edge");
  const offered = () => [...(edges()?.options ?? [])].map((option) => option.textContent?.trim());
  const choose = async (label: string) => {
    const list = edges();
    if (!list) throw new Error("Missing the list of model edges");
    list.selectedIndex = offered().indexOf(label);
    fireEvent.change(list);
    await editor.updateComplete;
  };
  /** Each drawn edge as its state and both ends, in sheet coordinates. */
  const drawn = (state: string) =>
    [...editor.querySelectorAll(`g[data-projection="${state}"] line`)].map((line) =>
      ["x1", "y1", "x2", "y2"].map((name) => Number(line.getAttribute(name))).join(" "),
    );
  const sheet = () => {
    const svg = editor.querySelector<SVGSVGElement>("svg.cad-editor-sketch-sheet");
    if (!svg) throw new Error("Missing the sketch canvas");
    svg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 500 }) as DOMRect;
    return svg;
  };
  // The blank canvas is 120 × 100 mm around the origin, so five pixels are one millimetre.
  const pick = async (x: number, y: number) => {
    fireEvent.click(sheet(), { clientX: 300 + 5 * x, clientY: 250 - 5 * y });
    await editor.updateComplete;
  };
  const built = () => waitFor(() => expect(design.shown.isBuilding).toBe(false));
  await design.opened;
  await built();
  await waitFor(() => expect(design.drawing.selection.models).toHaveLength(bodies));
  await editor.updateComplete;
  return { design, editor, needs, press, type, submit, form, offered, choose, drawn, pick, built };
}

const last = (design: OpenDesign) => design.shown.state.design.steps.at(-1);
const frontTop = { kind: "edge", faces: ["s_plate/end", "s_plate/side/front"] };
const backTop = { kind: "edge", faces: ["s_plate/end", "s_plate/side/back"] };

test("model edges are projected from the list and the canvas, kept through a tool change, and saved", {
  timeout: 15_000,
}, async () => {
  const { design, editor, press, type, submit, form, offered, choose, drawn, pick, built } = await mount();
  try {
    await press("Sketch");
    await submit("Choose a sketch plane");
    await press("Project edge");
    expect(form("Project edges")).not.toBeNull();
    expect(form("Rectangle")).toBeNull();
    // The four upright edges point straight at this plane, so they are not offered.
    expect(offered()).toHaveLength(8);
    expect(offered().includes("Front top edge, Body 1")).toBe(true);
    expect(document.activeElement?.id).toBe("cad-projection-edge");

    await choose("Front top edge, Body 1");
    expect(drawn("chosen")).toEqual(["0 0 30 0"]);
    await submit("Project edges");
    expect(drawn("linked")).toEqual(["0 0 30 0"]);
    expect(offered()).toHaveLength(7);
    expect(offered().includes("Front top edge, Body 1")).toBe(false);

    // Too far from any edge to mean one.
    await pick(15, 10);
    expect(drawn("linked")).toHaveLength(1);
    await pick(15, 20.5);
    expect(drawn("linked")).toEqual(["0 0 30 0", "30 -20 0 -20"]);
    await press("Remove projected edge 1");
    expect(drawn("linked")).toEqual(["30 -20 0 -20"]);
    expect(offered().includes("Front top edge, Body 1")).toBe(true);

    fireEvent.keyDown(editor.querySelector("#cad-projection-edge") as Element, { key: "Escape" });
    await editor.updateComplete;
    expect(form("Rectangle")).not.toBeNull();
    expect(drawn("linked")).toHaveLength(1);
    await press("Circle");
    await press("Rectangle");
    expect(drawn("linked")).toHaveLength(1);
    await type("Width", "10");
    await type("Height", "4");
    await submit("Rectangle");
    await waitFor(() =>
      expect(last(design)).toMatchObject({
        type: "sketch",
        version: 14,
        name: "Sketch 1",
        input: { shape: "rectangle", width: "10 mm", projections: [{ id: "projection_2", edge: backTop }] },
      }),
    );
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));
    await built();
    expect(design.shown.failures.size).toBe(0);

    design.undo();
    await waitFor(() => expect(design.shown.state.design.steps).toHaveLength(2));
    design.redo();
    await waitFor(() => expect(design.shown.state.design.steps).toHaveLength(3));
    await built();
    await editor.updateComplete;
    await press("Sketch 1");
    expect(drawn("linked")).toEqual(["30 -20 0 -20"]);
    await press("Project edge");
    const list = within(editor).getByRole("list", { name: "Projected edges", hidden: true });
    const rows = within(list).getAllByRole("listitem", { hidden: true });
    expect(rows.map((row) => row.textContent?.trim().split(/\s{2,}/))).toEqual([
      ["Back top edge, Body 1", "Remove projected edge 1"],
    ]);
    await press("Remove projected edge 1");
    await press("Done");
    await submit("Rectangle");
    await waitFor(() => expect(last(design)?.input).not.toHaveProperty("projections"));
  } finally {
    design.close();
  }
});

const guide = (version: number, more: Step["input"] = {}) =>
  step("s_guide", "sketch", version, "Guide", { ...rectangle, width: "5 mm", height: "5 mm", ...more });

test("a sketch offers only edges made before it, and an earlier sketch upgrades when it saves a projection", {
  timeout: 15_000,
}, async () => {
  const early = guide(11);
  const { design, needs, press, submit, form, offered, drawn, built } = await mount({
    ...model,
    steps: [...model.steps, early],
  });
  try {
    // The plate comes after its own outline, so the outline cannot project the plate's edges.
    await press("Base");
    await press("Project edge");
    expect(offered()).toEqual([]);
    needs.getByText("No model edge is left to project onto this plane.", { exact: false });
    expect(needs.getByRole("button", { name: "Project edge", hidden: true })).toHaveProperty("disabled", true);
    await submit("Project edges");
    expect(drawn("linked")).toEqual([]);
    await press("Done");
    await press("Cancel sketch");

    await press("Guide");
    await press("Project edge");
    expect(offered()).toHaveLength(8);
    await submit("Project edges");
    await press("Done");
    await submit("Rectangle");
    await waitFor(() => expect(last(design)).toMatchObject({ id: "s_guide", version: 12 }));
    expect(last(design)?.input["projections"]).toHaveLength(1);
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));
    await built();
    expect(design.shown.failures.size).toBe(0);
    design.undo();
    await waitFor(() => expect(last(design)).toEqual(early));
  } finally {
    design.close();
  }
});

test("a sketch whose edge is lost says so, and shows the link so that it can be removed", {
  timeout: 15_000,
}, async () => {
  const gone = { kind: "edge", faces: ["s_plate/end", "s_plate/side/gone"] };
  const links = [
    { id: "projection_1", edge: gone },
    { id: "projection_2", edge: frontTop },
  ];
  const failing = { ...model, steps: [...model.steps, guide(12, { projections: links })] };
  const { design, editor, needs, press, submit, form, built } = await mount(failing, 0);
  try {
    await waitFor(() =>
      expect(design.shown.failures.get("s_guide")).toEqual({ reason: "missing", field: "input.projections.0.edge" }),
    );
    await editor.updateComplete;
    needs.getByText("The edge it needs is gone.", { exact: false });

    await press("Guide");
    await press("Project edge");
    const list = needs.getByRole("list", { name: "Projected edges", hidden: true });
    expect(within(list).getAllByRole("listitem", { hidden: true })).toHaveLength(2);
    await press("Remove projected edge 1");
    await press("Done");
    await submit("Rectangle");
    await waitFor(() => expect(last(design)?.input["projections"]).toEqual([links[1] ?? null]));
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));
    await built();
    await waitFor(() => expect(design.shown.failures.size).toBe(0));
  } finally {
    design.close();
  }
});

test("a sketch stops taking projections at its limit, and a pending sketch offers none", {
  timeout: 15_000,
}, async () => {
  const { design } = await mount();
  try {
    const drawing = {
      phase: "draw",
      open: design,
      base: design.shown.state,
      area: [-60, -50, 120, 100],
      input: { shape: "rectangle", plane: "xy", x: "0", y: "0", width: "", height: "" },
    } as const;
    expect(startProjection({ ...drawing, pending: true })).toBeUndefined();
    const mode = startProjection(drawing);
    if (!mode) throw new Error("Expected the projection mode");
    expect(mode.edges).toHaveLength(8);
    const links = Array.from({ length: MAX_PROJECTIONS }, (_, at) => ({
      id: `projection_${at + 1}`,
      edge: { kind: "edge", faces: ["s_plate/end", `s_plate/side/wall_${at}`] } as const,
    }));
    const refused = projectChosen({ ...mode, links });
    expect(refused.links).toHaveLength(MAX_PROJECTIONS);
    expect(refused.issue).toBe("This sketch already has as many projected edges as it can keep.");
    expect(projectChosen({ ...mode, chosen: 99 })).toMatchObject({ links: [] });
  } finally {
    design.close();
  }
});
