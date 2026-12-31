import { expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import { nothing, render } from "lit";
import {
  type PlacementAxis,
  type PlacementInspectorActions,
  type PlacementInspectorView,
  placementInspector,
} from "../placement-inspector";

const move: PlacementInspectorView = {
  mode: "move",
  selectionTitle: "Fixture collar",
  selectionCount: 1,
  selectionKey: "collar",
  values: [72, 158, 0],
};
const scale: PlacementInspectorView = {
  ...move,
  mode: "scale",
  values: [85, 100, 100],
  dimensionsMm: [39.1, 46, 12],
  uniform: false,
};

function mount(initial: PlacementInspectorView) {
  const host = document.createElement("div");
  document.body.append(host);
  let view = initial;
  const edits: { readonly axis: PlacementAxis; readonly value: number }[] = [];
  const actions: PlacementInspectorActions = {
    commit: (axis, value) => edits.push({ axis, value }),
    setUniform: (uniform) => {
      if (view.mode === "scale") show({ ...view, uniform });
    },
    reset: () => show({ ...view, values: [0, 0, 0] }),
    close: () => render(nothing, host),
  };
  function show(next: PlacementInspectorView) {
    view = next;
    render(placementInspector(view, actions), host);
  }
  show(initial);
  return { edits, show };
}

function field(name: string) {
  const input = screen.getByRole("spinbutton", { name });
  if (!(input instanceof HTMLInputElement)) throw new Error(`Expected a numeric field: ${name}`);
  return input;
}

function typeInto(input: HTMLInputElement, value: string) {
  input.focus();
  fireEvent.input(input, { target: { value } });
}

test("a keyboard confirmation submits one signed position edit without losing field focus", () => {
  const { edits, show } = mount(move);
  const x = field("X position (millimetres)");
  typeInto(x, "-15.5");
  expect(edits).toEqual([]);
  fireEvent.keyDown(x, { key: "Enter" });
  expect(edits).toEqual([{ axis: "x", value: -15.5 }]);
  expect(document.activeElement === x).toBe(true);
  show({ ...move, values: [-15.5, 158, 0] });
  expect(x.valueAsNumber).toBe(-15.5);

  fireEvent.keyDown(x, { key: "Enter" });
  field("Y position (millimetres)").focus();
  expect(edits).toEqual([{ axis: "x", value: -15.5 }]);
});

test.each(["", "not a number", "1e309", "0", "-10"])(
  "an invalid scale entry %j leaves the controlled percentage unchanged",
  (text) => {
    const { edits } = mount(scale);
    const x = field("X scale (percent)");
    fireEvent.input(x, { target: { value: text } });
    fireEvent.keyDown(x, { key: "Enter" });
    expect(edits).toEqual([]);
    expect(x.valueAsNumber).toBe(85);

    fireEvent.input(x, { target: { value: "87.5" } });
    fireEvent.keyDown(x, { key: "Enter" });
    expect(edits).toEqual([{ axis: "x", value: 87.5 }]);
  },
);

test("an unconfirmed edit is discarded when focus leaves the field", () => {
  const { edits } = mount(move);
  const y = field("Y position (millimetres)");
  const z = field("Z position (millimetres)");
  typeInto(y, "160");
  z.focus();
  expect(y.valueAsNumber).toBe(158);
  expect(document.activeElement === z).toBe(true);
  expect(edits).toEqual([]);
});

test("Escape first cancels the draft, then closes the inspector without committing", () => {
  const { edits } = mount(move);
  const z = field("Z position (millimetres)");
  typeInto(z, "12");
  fireEvent.keyDown(z, { key: "Escape" });
  expect(z.valueAsNumber).toBe(0);
  expect(document.activeElement === z).toBe(true);

  fireEvent.keyDown(z, { key: "Escape" });
  expect(screen.queryByRole("region")).toBeNull();
  expect(edits).toEqual([]);
});

test("a changed selection discards a focused draft even when the new selection has the same position", () => {
  const { edits, show } = mount(move);
  const x = field("X position (millimetres)");
  typeInto(x, "35");
  show({ ...move, selectionKey: "another-collar" });
  const next = field("X position (millimetres)");
  expect(next.valueAsNumber).toBe(72);
  next.focus();
  fireEvent.keyDown(next, { key: "Enter" });
  expect(edits).toEqual([]);
});

test("group rotation uses degrees for each axis and Reset restores the parent values", () => {
  const { edits } = mount({ ...move, mode: "rotate", selectionCount: 2, values: [0, 0, 30] });
  const group = screen.getByRole("region", { name: "Rotate · 2 parts" });
  const z = field("Z rotation (degrees)");
  expect(z.valueAsNumber).toBe(30);
  typeInto(z, "-45");
  fireEvent.keyDown(z, { key: "Enter" });
  expect(edits).toEqual([{ axis: "z", value: -45 }]);
  within(group).getByRole("button", { name: "Reset" }).click();
  expect(z.valueAsNumber).toBe(0);
});

test("scale shows parent-supplied axis dimensions and the uniform checkbox updates via the parent", () => {
  const { edits, show } = mount(scale);
  const size = screen.getByRole("group", { name: "Resulting dimensions in millimetres" });
  const dimensions = () =>
    within(size)
      .getAllByRole("definition")
      .map((item) => item.textContent);
  expect(dimensions()).toEqual(["39.1 mm", "46 mm", "12 mm"]);
  const uniform = screen.getByRole("checkbox", { name: "Uniform scale" });
  uniform.click();
  expect(screen.getByRole("checkbox", { name: "Uniform scale", checked: true }).isConnected).toBe(true);

  const y = field("Y scale (percent)");
  typeInto(y, "125");
  fireEvent.keyDown(y, { key: "Enter" });
  expect(edits).toEqual([{ axis: "y", value: 125 }]);
  show({ ...scale, uniform: true, values: [106.25, 125, 125], dimensionsMm: [48.875, 57.5, 15] });
  expect(dimensions()).toEqual(["48.875 mm", "57.5 mm", "15 mm"]);
});
