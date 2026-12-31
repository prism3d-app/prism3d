import { expect, test } from "bun:test";
import { waitFor, within } from "@testing-library/dom";
import {
  cutting,
  leftEdge,
  OtherEngine,
  raised,
  rounded,
  sketched,
  slotted,
  types,
} from "../../../build/__tests__/steps";
import type { Failure } from "../../../build/failure";
import type { Step } from "../../../design/design";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { opening } from "../../../open/origin";
import { element } from "../editor";
import { firstFailed } from "../failed";

customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const round = rounded("s_round", [leftEdge]);
const cut = cutting("s_cut", "s_base", "s_up/1");

test.each<[Step, Failure, string]>([
  [round, { reason: "missing", field: "input.edges.0" }, "The edge it needs is gone."],
  [round, { reason: "ambiguous", field: "input.edges.0" }, "CAD can’t tell which edge it needs."],
  [raised("s_up", "s_base", "1 mm"), { reason: "missing", field: "input.profile" }, "The step it needs is gone."],
  [cutting("s_cut", "s_base", "s_up/1"), { reason: "missing", field: "input.cut" }, "The body it needs is gone."],
  [round, { reason: "missing", field: "input.gone.0" }, "The part it needs is gone."],
  [round, { reason: "impossible", items: [] }, "Its shape can’t be made with these sizes."],
  [
    sketched("s_flat", "0 mm", "10 mm"),
    { reason: "sketch-plane", field: "input.face", problem: "not-planar" },
    "This sketch’s face is no longer flat.",
  ],
  [
    sketched("s_flat", "0 mm", "10 mm"),
    { reason: "sketch-plane", field: "input.face", problem: "degenerate" },
    "This sketch’s plane can’t keep its direction on that face.",
  ],
  [
    sketched("s_flat", "0 mm", "10 mm"),
    { reason: "projection", field: "input.projections.0.edge" },
    "A projected edge can’t be drawn on this sketch’s plane.",
  ],
  [cut, { reason: "cut", outcome: "empty" }, "This cut would remove the whole body."],
  [
    cut,
    { reason: "cut", outcome: "split" },
    "This cut would split the body. Change the profile or depth to leave one solid.",
  ],
  [cut, { reason: "cut", outcome: "no-material" }, "This cut would not remove material from the chosen body."],
  [
    cut,
    { reason: "extrude-end-face", field: "input.endFace", problem: "not-parallel" },
    "The end face is not parallel to the sketch.",
  ],
  [round, { reason: "attachment", problem: "missing" }, "The original STEP file is missing."],
  [round, { reason: "attachment", problem: "capacity" }, "The STEP file is too large or complex to build."],
  [round, { reason: "attachment", problem: "no-solids" }, "The STEP file contains no solids."],
  [
    round,
    { reason: "attachment", problem: "invalid-solid" },
    "The STEP file contains a solid that can’t be used for editing.",
  ],
  [round, { reason: "attachment", problem: "unsafe" }, "The original STEP file can’t be read safely."],
  [round, { reason: "source", step: "s_up" }, "A step it needs failed."],
])("it says why in plain words: %#", (step, failure, reason) => {
  const shown = { ...opening({ ...slotted, steps: [step] }), failures: new Map([[step.id, failure]]) };
  expect(firstFailed(shown)).toEqual({ name: step.name, reason });
});

test("it names the first of several, which can be why the others failed", () => {
  const steps = [sketched("s_base", "0 mm", "1 mm"), raised("s_up", "s_base", "1 mm"), round];
  const failures = new Map<string, Failure>([
    ["s_round", { reason: "source", step: "s_up" }],
    ["s_up", { reason: "impossible", items: [] }],
  ]);
  expect(firstFailed({ ...opening({ ...slotted, steps }), failures })?.name).toBe("s_up");
  expect(firstFailed(opening(slotted))).toBeUndefined();
});

test("the editor marks the step, explains it and keeps the last good model", async () => {
  const start = async () => new OtherEngine();
  const design = new OpenDesign("Bracket", slotted, {}, () => new LocalWorker({ types, start }));
  const editor = Object.assign(new element(), { design });
  document.body.append(editor);
  const page = within(editor);
  await waitFor(() => expect(page.queryAllByText("1 body")).toHaveLength(1));
  await design.run({
    type: "step.add",
    step: "round",
    name: "Soft edge",
    input: { edges: [leftEdge], radius: "80 mm" },
  });
  const message = await page.findByRole("status", { name: "Failed step" });
  expect(within(message).getByRole("heading").textContent).toBe("Soft edge failed.");
  expect(within(message).queryByRole("button", { name: "Choose face" })).toBeNull();
  const marked = page.getAllByRole("listitem").filter((row) => within(row).queryByText("Failed"));
  expect(marked).toHaveLength(1);
  expect(within(marked[0] ?? message).getByText("Soft edge")).toBeTruthy();
  expect(page.getByText("Last good model")).toBeTruthy();
  design.undo();
  await waitFor(() => expect(page.queryAllByRole("status", { name: "Failed step" })).toHaveLength(0));
  expect(page.queryAllByText("Failed")).toHaveLength(0);
  expect(page.getByText("1 body")).toBeTruthy();
  design.close();
});
