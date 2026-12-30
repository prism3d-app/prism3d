import { afterEach, expect, test } from "bun:test";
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
  steps: [{ id: "s_chain", type: "sketch", version: 12, name: "Chain", enabled: true, madeBy: "person", input }],
});
const guide = (id: string, [startX, startY, endX, endY]: readonly number[]) => ({
  id,
  startX: `${startX} mm`,
  startY: `${startY} mm`,
  endX: `${endX} mm`,
  endY: `${endY} mm`,
});
const floor = { id: "line_1", length: "span", angle: "0 deg" };
const wall = { id: "line_2", length: "10 mm", angle: "90 deg" };
const corner = {
  shape: "line",
  plane: "xy",
  x: "0 mm",
  y: "0 mm",
  segments: [floor, wall],
  construction: [
    guide("shelf", [0, 4, 20, 4]),
    guide("ceiling", [0, 15, 20, 15]),
    guide("post", [3, -5, 3, 5]),
    guide("fence", [-4, -5, -4, 5]),
  ],
};
const span = { id: "p_span", name: "span", kind: "length", value: "10 mm", note: "" } as const;
const cornered = { ...sketch(corner), parameters: [span] };

async function mount(designValue: Design) {
  const design = new OpenDesign("Trim", designValue, {}, () => {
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
  const submit = async () => {
    fireEvent.submit(needs.getByRole("form", { name: "Trim or extend", hidden: true }));
    await editor.updateComplete;
  };
  const stops = () => editor.querySelector<HTMLSelectElement>("#cad-trim-stop");
  const offered = () => [...(stops()?.options ?? [])].map((option) => option.textContent?.trim());
  const chosen = () => offered()[stops()?.selectedIndex ?? -1];
  const choose = async (label: string) => {
    const list = stops();
    if (!list) throw new Error("Missing the list of stops");
    list.selectedIndex = offered().indexOf(label);
    fireEvent.change(list);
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
  const ends = (selector: string) =>
    [...editor.querySelectorAll(selector)].map((line) =>
      ["x1", "y1", "x2", "y2"].map((name) => Number(line.getAttribute(name))).join(" "),
    );
  const saved = () => design.shown.state.design.steps[0]?.input;
  await design.opened;
  await waitFor(() => expect(design.shown.isBuilding).toBe(false));
  await editor.updateComplete;
  return { design, editor, needs, button, press, form, submit, offered, chosen, choose, pick, ends, saved };
}

const stopsOf = {
  shelf: "Trim the end at construction line 1 · X 10 mm, Y 4 mm",
  ceiling: "Extend the end to construction line 2 · X 10 mm, Y 15 mm",
  post: "Trim the start at construction line 3 · X 3 mm, Y 0 mm",
  fence: "Extend the start to construction line 4 · X -4 mm, Y 0 mm",
};

test("an end is trimmed from the list and the other from the canvas, each shown first, and both are saved", {
  timeout: 15_000,
}, async () => {
  const { design, editor, needs, button, press, form, submit, offered, chosen, choose, pick, ends, saved } =
    await mount(cornered);
  try {
    await press("Chain");
    await press("Trim or extend");
    expect(form("Trim or extend")).not.toBeNull();
    expect(form("Line")).toBeNull();
    expect(document.activeElement?.id).toBe("cad-trim-stop");
    expect(offered()).toEqual([stopsOf.shelf, stopsOf.ceiling, stopsOf.post, stopsOf.fence]);
    expect(editor.querySelectorAll("circle[data-stop]")).toHaveLength(4);
    expect(editor.querySelectorAll("circle[data-stop][data-chosen]")).toHaveLength(1);

    // The part that would go is drawn dashed from the end as it is, and nothing has changed yet.
    expect(ends("line[data-preview]")).toEqual(["10 -10 10 -4"]);
    expect(ends('line[data-segment="line_2"]')).toEqual(["10 0 10 -10"]);
    needs.getByText(
      "The end would be at X 10 mm, Y 4 mm. This takes the dashed part off segment 2. No other segment changes. The new size is saved as a number, in place of any formula.",
    );
    expect(button("Trim")).toBeDefined();
    await choose(stopsOf.ceiling);
    expect(ends("line[data-preview]")).toEqual(["10 -10 10 -15"]);
    needs.getByText("The end would be at X 10 mm, Y 15 mm. This adds the dashed part to segment 2.", { exact: false });
    expect(button("Extend")).toBeDefined();

    await choose(stopsOf.shelf);
    await submit();
    expect(ends('line[data-segment="line_2"]')).toEqual(["10 0 10 -4"]);
    expect(ends('line[data-segment="line_1"]')).toEqual(["0 0 10 0"]);
    // The end is on the shelf now, so the shelf is no longer a place for it to stop.
    expect(offered()).toEqual([stopsOf.ceiling, stopsOf.post, stopsOf.fence]);

    // Open sheet, away from every stop, chooses nothing.
    await pick(15, -3);
    expect(chosen()).toBe(stopsOf.ceiling);
    await pick(3.2, 0.2);
    expect(chosen()).toBe(stopsOf.post);
    expect(ends("line[data-preview]")).toEqual(["0 0 3 0"]);
    await submit();
    expect(ends('line[data-segment="line_1"]')).toEqual(["3 0 10 0"]);

    fireEvent.keyDown(editor.querySelector("#cad-trim-stop") as Element, { key: "Escape" });
    await editor.updateComplete;
    expect(form("Trim or extend")).toBeNull();
    expect(form("Line")).not.toBeNull();
    await press("Finish sketch");
    // Only the two sizes that changed, and the start that moved, are rewritten. Every ID and angle is kept.
    await waitFor(() =>
      expect(saved()).toEqual({
        ...corner,
        x: "3 mm",
        y: "0 mm",
        segments: [
          { ...floor, length: "7 mm" },
          { ...wall, length: "4 mm" },
        ],
      }),
    );
    await waitFor(() => expect(form("Line") === null).toBe(true));
    design.undo();
    await waitFor(() => expect(saved()).toEqual(corner));
  } finally {
    design.close();
  }
});

const quarter = { kind: "arc", id: "arc_1", radius: "5 mm", start: "0 deg", sweep: "90 deg" };
const bowed = {
  shape: "path",
  plane: "xy",
  x: "0 mm",
  y: "0 mm",
  segments: [quarter],
  construction: [guide("chord", [-9, 3, 9, 3])],
};
const degreesOf = (text: unknown) => Number(String(text).replace(" deg", ""));

test("an arc is carried on round its circle from one end and cut back from the other, keeping its centre", {
  timeout: 15_000,
}, async () => {
  const { press, submit, offered, choose, saved, form } = await mount(sketch(bowed));
  const arc = (): Record<string, unknown> => {
    const segments = saved()?.["segments"];
    return Array.isArray(segments) ? Object(segments[0]) : {};
  };
  await press("Chain");
  await press("Trim or extend");
  expect(offered()).toEqual([
    "Trim the end at construction line 1 · X 4 mm, Y 3 mm",
    "Extend the end to construction line 1 · X -4 mm, Y 3 mm",
    "Trim the start at construction line 1 · X 4 mm, Y 3 mm",
    "Extend the start to construction line 1 · X -4 mm, Y 3 mm",
  ]);
  await choose("Extend the end to construction line 1 · X -4 mm, Y 3 mm");
  await submit();
  await choose("Trim the start at construction line 1 · X 4 mm, Y 3 mm");
  await submit();
  // Both ends are on the chord now, so nothing is left to stop at.
  expect(offered()).toEqual([]);
  await press("Done");
  await press("Finish sketch");
  await waitFor(() => expect(form("Center arc") === null).toBe(true));
  const across = (Math.atan2(3, 4) * 180) / Math.PI;
  expect(arc()).toMatchObject({ kind: "arc", id: "arc_1", radius: "5 mm" });
  expect(degreesOf(arc()["start"])).toBeCloseTo(across, 9);
  expect(degreesOf(arc()["sweep"])).toBeCloseTo(180 - 2 * across, 9);
  expect(saved()).toMatchObject({ x: "0 mm", y: "0 mm" });
});

test("only an open chain is offered the tool, and a chain with nowhere to stop says so", {
  timeout: 15_000,
}, async () => {
  const closed = await mount({ ...sketch({ ...corner, close: "line_3" }), parameters: [span] });
  await closed.press("Chain");
  expect(closed.button("Trim or extend")).toBeUndefined();
  closed.design.close();
  document.body.replaceChildren();

  const box = await mount(
    sketch({ shape: "rectangle", plane: "xy", x: "0 mm", y: "0 mm", width: "9 mm", height: "4 mm" }),
  );
  await box.press("Chain");
  expect(box.button("Trim or extend")).toBeUndefined();
  box.design.close();
  document.body.replaceChildren();

  const { construction: _, ...bare } = corner;
  const alone = await mount({ ...sketch(bare), parameters: [span] });
  await alone.press("Chain");
  await alone.press("Trim or extend");
  expect(alone.offered()).toEqual([]);
  alone.needs.getByText("Neither end of this chain crosses, or points at,", { exact: false });
  expect(alone.button("Trim")).toHaveProperty("disabled", true);
  await alone.submit();
  await alone.press("Done");
  expect(alone.form("Line")).not.toBeNull();
  alone.design.close();
});

test("a stop that would leave no room for a rounded corner is not offered", { timeout: 15_000 }, async () => {
  const rounded = {
    ...corner,
    rounds: [{ id: "round_1", after: "line_1", radius: "5 mm" }],
    construction: [guide("low", [0, 2, 20, 2]), guide("shelf", [0, 7, 20, 7])],
  };
  const { press, offered, design } = await mount({ ...sketch(rounded), parameters: [span] });
  await press("Chain");
  await press("Trim or extend");
  // Two millimetres of wall cannot hold a five millimetre corner; seven can.
  expect(offered()).toEqual(["Trim the end at construction line 2 · X 10 mm, Y 7 mm"]);
  design.close();
});
