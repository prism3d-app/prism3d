import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { OtherEngine } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN, type Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

afterEach(() => document.body.replaceChildren());

async function mount(designValue = EMPTY_DESIGN) {
  const design = new OpenDesign("Sketch planes", designValue, {}, () => {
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
  const pressed = (name: string) =>
    [...editor.querySelectorAll("button")]
      .find((node) => node.textContent?.trim() === name)
      ?.getAttribute("aria-pressed");
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return { design, editor, needs, press, type, submit, form, value, pressed };
}

const first = (design: OpenDesign) => design.shown.state.design.steps[0];

test("a new sketch starts on a moved, tilted plane, keeps it when the tool changes, and saves its formulas", {
  timeout: 15_000,
}, async () => {
  const { design, editor, press, type, submit, form, pressed } = await mount();
  try {
    await press("Sketch");
    await press("XZ");
    expect(pressed("X axis")).toBe("true");
    await type("Offset", "5");
    await type("Tilt", "30");
    await press("Z axis");
    expect([pressed("X axis"), pressed("Z axis")]).toEqual(["false", "true"]);
    await submit("Choose a sketch plane");
    expect(form("Rectangle")).not.toBeNull();
    expect(editor.querySelector(".cad-editor-selection")?.textContent).toBe("Moved XZ plane · Rectangle");
    expect(editor.querySelector(".cad-editor-sketch-axes-key")?.textContent).toBe("Across: U · Up: V");
    expect(editor.querySelector("svg.cad-editor-sketch-sheet")?.getAttribute("aria-label")).toBe("XZ sketch canvas");

    await press("Circle");
    await press("Line");
    await press("Rectangle");
    await type("Corner U", "1");
    await type("Width", "10");
    await type("Height", "4");
    await submit("Rectangle");
    await waitFor(() =>
      expect(first(design)).toMatchObject({
        type: "sketch",
        version: 15,
        input: {
          shape: "rectangle",
          plane: "xz",
          x: "1 mm",
          width: "10 mm",
          placement: { distance: "5 mm", angle: "30 deg", axis: "up" },
        },
      }),
    );
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));

    await press("Extrude");
    const choice = [...editor.querySelectorAll("button")].find((node) => node.textContent?.includes("Sketch 1"));
    if (!choice) throw new Error("Missing the sketch to extrude");
    fireEvent.focus(choice);
    await editor.updateComplete;
    expect(editor.querySelector(".cad-editor-extrude-sheet .cad-editor-sketch-axes-key")?.textContent).toBe(
      "Across: U · Up: V",
    );
  } finally {
    design.close();
  }
});

test("an unusable offset or tilt stays in the chooser, and a plane left in place saves a plain sketch", async () => {
  const { design, needs, press, type, submit, form } = await mount({ ...EMPTY_DESIGN, units: "in" });
  try {
    await press("Sketch");
    await type("Offset", "30 deg");
    await submit("Choose a sketch plane");
    expect(needs.getByRole("alert", { hidden: true }).textContent).toBe(
      "Enter a valid offset distance and tilt angle.",
    );
    expect(form("Rectangle")).toBeNull();
    await type("Offset", "0");
    expect(needs.queryByRole("alert", { hidden: true })).toBeNull();
    await type("Tilt", "2 in");
    await submit("Choose a sketch plane");
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    await type("Tilt", "360");
    await submit("Choose a sketch plane");
    expect(needs.getByLabelText("Corner X")).toBeTruthy();
    await type("Width", "2");
    await type("Height", "1");
    await submit("Rectangle");
    await waitFor(() => expect(first(design)?.input).toMatchObject({ plane: "xy", width: "2 in" }));
    expect(first(design)?.input).not.toHaveProperty("placement");
    expect(design.shown.state.design.steps).toHaveLength(1);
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
  input: { shape: "rectangle", plane: "yz", x: "0 mm", y: "0 mm", width: "10 mm", height: "4 mm" },
};

test("a reopened sketch moves its plane, upgrades when saved, and returns to its base plane", {
  timeout: 15_000,
}, async () => {
  const { design, editor, needs, press, type, submit, form, value } = await mount({ ...EMPTY_DESIGN, steps: [early] });
  try {
    await press("Sketch 1");
    await press("Sketch plane");
    expect(needs.getByText("Base plane: YZ")).toBeTruthy();
    expect(needs.queryByRole("group", { name: "Base planes", hidden: true })).toBeNull();
    expect([value("Offset"), value("Tilt")]).toEqual(["0", "0"]);
    await type("Offset", "9 mm");
    fireEvent.keyDown(needs.getByLabelText("Offset"), { key: "Escape" });
    await editor.updateComplete;
    expect(form("Sketch plane")).toBeNull();
    expect(form("Rectangle")).not.toBeNull();

    await press("Sketch plane");
    expect(value("Offset")).toBe("0");
    await type("Offset", "span");
    await submit("Sketch plane");
    expect(needs.getByRole("alert", { hidden: true })).toBeTruthy();
    await type("Offset", "2");
    await type("Tilt", "-15 deg");
    await submit("Sketch plane");
    expect(needs.getByLabelText("Corner U")).toBeTruthy();
    expect(value("Width")).toBe("10 mm");
    await submit("Rectangle");
    const placement = { distance: "2 mm", angle: "-15 deg", axis: "across" };
    await waitFor(() => expect(first(design)).toMatchObject({ id: "s_early", version: 10, input: { placement } }));
    await waitFor(() => expect(form("Rectangle") === null).toBe(true));

    design.undo();
    await waitFor(() => expect(first(design)).toEqual(early));
    design.redo();
    await waitFor(() => expect(first(design)?.version).toBe(10));
    await waitFor(() => expect(design.shown.isBuilding).toBe(false));
    await editor.updateComplete;

    await press("Sketch 1");
    await press("Sketch plane");
    expect([value("Offset"), value("Tilt")]).toEqual(["2 mm", "-15 deg"]);
    await press("Cancel");
    expect(needs.getByLabelText("Corner U")).toBeTruthy();
    await press("Sketch plane");
    await type("Offset", "0");
    await type("Tilt", "0");
    await submit("Sketch plane");
    expect(needs.getByLabelText("Corner Y")).toBeTruthy();
    await submit("Rectangle");
    await waitFor(() => expect(first(design)?.input).not.toHaveProperty("placement"));
    expect(first(design)).toMatchObject({ id: "s_early", version: 10, input: early.input });
  } finally {
    design.close();
  }
});
