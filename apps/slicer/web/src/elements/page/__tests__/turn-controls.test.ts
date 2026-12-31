import { expect, test } from "bun:test";
import type { Transform } from "@prism3d/shared/viewport";
import { fireEvent, screen, within } from "@testing-library/dom";
import { partKey } from "../../../open/part-placements";
import type { TurnProposal } from "../../../open/turn-projection";
import { dialog, dialogButton, mountPartControls, original } from "./part-controls-fixture";

const start = () => screen.getByRole("button", { name: "Reduce supports" });
const noEdits = { edits: [], unchanged: 1, unverified: 0 };
const correction: Transform = [
  [1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
  [0, 2, 0],
];
const proposal: TurnProposal = {
  edits: [{ part: original, correction, before: 10, after: 5 }],
  unchanged: 0,
  unverified: 0,
};

test("keyboard confirmation shows the reply without editing, then applies it to the same part", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  fireEvent.keyDown(start(), { key: "r" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(start(), { key: "R", shiftKey: true });
  expect(screen.getByRole("progressbar", { name: "Estimating support exposure" }).isConnected).toBe(true);
  const { id, keys } = await worker.turning.promise;
  expect(keys).toEqual([partKey(original)]);
  worker.finishTurn(id, proposal);
  await screen.findByText(/Estimated 50% less support exposure/);
  expect(model.history.undo).toBe(false);
  dialogButton("Reduce supports", "Apply turn").click();
  expect(model.parts.membership("plate1")?.placements).toEqual([{ part: original, transform: correction }]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("cancel while estimating ignores the worker reply and restores focus", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  start().click();
  const { id } = await worker.turning.promise;
  dialogButton("Reduce supports", "Cancel").click();
  worker.finishTurn(id, proposal);
  await Promise.resolve();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(start());
  expect(model.history.undo).toBe(false);
});

test("a new lock expires an open confirmation without changing placement", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  start().click();
  worker.finishTurn((await worker.turning.promise).id, proposal);
  const apply = await screen.findByRole("button", { name: "Apply turn" });
  expect(model.parts.setPartLock("plate1", [original], true)).toBe(true);
  apply.click();
  expect(within(dialog("Cannot turn automatically")).getByRole("alert").isConnected).toBe(true);
  expect(screen.getByText(/The plate changed/).isConnected).toBe(true);
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
  dialogButton("Cannot turn automatically", "Back to plate").click();
  start().click();
  dialogButton("Cannot turn automatically", "Rotate by hand").click();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test.each([
  { reply: noEdits, title: "No clear improvement", message: "1 with no clear improvement" },
  { reply: undefined, title: "Cannot turn automatically", message: "estimate is unavailable" },
])("a $title estimate leaves history empty", async ({ reply, title, message }) => {
  const { model, worker } = await mountPartControls({ copying: true });
  start().click();
  worker.finishTurn((await worker.turning.promise).id, reply);
  const shown = await screen.findByRole("dialog", { name: title });
  expect(within(shown).getByText(new RegExp(message)).isConnected).toBe(true);
  dialogButton(title, "Back to plate").click();
  expect(model.history.undo).toBe(false);
});

test("a cancelled pending worker request does not queue a second computation", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  start().click();
  const { id } = await worker.turning.promise;
  dialogButton("Reduce supports", "Cancel").click();
  start().click();
  await screen.findByText(/estimate is unavailable/);
  worker.finishTurn(id, proposal);
  expect(model.history.undo).toBe(false);
});
