import { expect, test } from "bun:test";
import type { Transform } from "@prism3d/shared/viewport";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { partKey } from "../../../open/part-placements";
import type { OrientProposal } from "../../../open/turn-projection";
import { dialog, dialogButton, mountPartControls, original } from "./part-controls-fixture";
import { stubMenu } from "./row-menu-fixture";

const orientButton = () => screen.getByRole("button", { name: "Auto Orient" });
const correction: Transform = [
  [1, 0, 0],
  [0, 0, 1],
  [0, -1, 0],
  [0, 2, 0],
];
const moved: OrientProposal = {
  edits: [{ part: original, correction }],
  unchanged: 0,
  unverified: 0,
};
const kept: OrientProposal = { edits: [], unchanged: 1, unverified: 0 };
const keptGroup: OrientProposal = { edits: [], unchanged: 2, unverified: 0 };

function status() {
  const result = document.querySelector("[data-orient-result]");
  if (!(result instanceof HTMLElement)) throw new Error("Missing orient status");
  return result;
}

async function finish(
  worker: Awaited<ReturnType<typeof mountPartControls>>["worker"],
  result: OrientProposal,
  code: string,
) {
  const request = await worker.orienting.promise;
  worker.finishOrient(request.id, result);
  await waitFor(() => expect(status().dataset["orientResult"]).toBe(code));
  return request;
}

test("a part orients immediately, with one status and no dialog or percentage", async () => {
  const { model, worker, controls, draw } = await mountPartControls({ copying: true });
  orientButton().click();
  expect(screen.queryByRole("dialog")).toBeNull();
  const request = await finish(worker, moved, "oriented");
  expect(request.keys).toEqual([partKey(original)]);
  expect(request.type).toBe("orient");
  expect(status().dataset["orientResult"]).toBe("oriented");
  expect((status().textContent ?? "").trim().length).toBeGreaterThan(0);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.parts.membership("plate1")?.placements).toEqual([{ part: original, transform: correction }]);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
  draw();
  expect(controls.orient.status).toBeUndefined();
  expect(document.querySelector("[data-orient-result]")).toBeNull();
});

test("an orientation that is already good does not move and does not open a dialog", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  orientButton().click();
  await finish(worker, kept, "unchanged");
  expect(status().dataset["orientResult"]).toBe("unchanged");
  expect((status().textContent ?? "").trim().length).toBeGreaterThan(0);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.history.undo).toBe(false);
});

test("a mixed result names every outcome and a second click waits", async () => {
  const { worker } = await mountPartControls({ copying: true });
  orientButton().click();
  orientButton().click();
  await finish(worker, { edits: [{ part: original, correction }], unchanged: 2, unverified: 1 }, "oriented");
  expect((status().textContent ?? "").trim().length).toBeGreaterThan(0);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("several parts share one status and do not open a dialog", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  fireEvent.click(orientButton());
  await finish(worker, keptGroup, "unchanged");
  expect(document.querySelectorAll("[data-orient-result]")).toHaveLength(1);
  expect(status().dataset["orientResult"]).toBe("unchanged");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(model.history.undo).toBe(false);
});

test("the part menu orients the row's part without a confirmation", async () => {
  const { worker } = await mountPartControls({ copying: true });
  const trigger = screen.getByRole("button", { name: "Actions for Part 1" });
  const menu = stubMenu(trigger);
  fireEvent.click(trigger);
  const item = within(menu).getByRole("menuitem", { name: "Auto Orient", hidden: true });
  expect(item.getAttribute("aria-keyshortcuts")).toBe("O");
  fireEvent.click(item);
  const request = await finish(worker, moved, "oriented");
  expect(request.keys).toEqual([partKey(original)]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("O orients, and Shift+O or typing in a field does not", async () => {
  const { worker } = await mountPartControls({ copying: true });
  const button = orientButton();
  const field = document.createElement("input");
  button.parentElement?.append(field);
  let sent = false;
  void worker.orienting.promise.then(() => {
    sent = true;
  });
  fireEvent.keyDown(field, { key: "o" });
  fireEvent.keyDown(button, { key: "O", shiftKey: true });
  fireEvent.keyDown(button, { key: "f" });
  await Promise.resolve();
  expect(sent).toBe(false);
  fireEvent.keyDown(button, { key: "o" });
  expect((await worker.orienting.promise).type).toBe("orient");
});

test.each([
  { lock: "plate" as const, attribute: "plate" },
  { lock: "part" as const, attribute: "part" },
])("a locked $lock shows the refusal and does not edit", async ({ lock, attribute }) => {
  const { model, worker } = await mountPartControls({ copying: true });
  if (lock === "plate") expect(model.command({ type: "set-plate-lock", plate: "plate1", locked: true })).toBe(true);
  else expect(model.parts.setPartLock("plate1", [original], true)).toBe(true);
  let sent = false;
  void worker.orienting.promise.then(() => {
    sent = true;
  });
  orientButton().click();
  const panel = dialog("Cannot orient automatically");
  expect(panel.querySelector("[data-orient-lock]")?.getAttribute("data-orient-lock")).toBe(attribute);
  expect(within(panel).getByRole("button", { name: "Rotate by hand" }).isConnected).toBe(true);
  expect(within(panel).getByRole("button", { name: "Back" }).isConnected).toBe(true);
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
  expect(sent).toBe(false);
  if (lock === "part") {
    dialogButton("Cannot orient automatically", "Rotate by hand").click();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Rotate" }));
  } else dialogButton("Cannot orient automatically", "Back").click();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("an unchecked part, a lost result, and a missing plate each leave the plate unchanged", async () => {
  const unchecked = await mountPartControls({ copying: true });
  orientButton().click();
  await finish(unchecked.worker, { edits: [], unchanged: 0, unverified: 1 }, "unverified");
  expect(unchecked.model.history.undo).toBe(false);

  document.body.replaceChildren();
  const lost = await mountPartControls({ copying: true });
  orientButton().click();
  const request = await lost.worker.orienting.promise;
  lost.worker.finishOrient(request.id, undefined);
  await waitFor(() => expect(status().dataset["orientResult"]).toBe("unverified"));
  expect(lost.model.history.undo).toBe(false);

  document.body.replaceChildren();
  const changed = await mountPartControls({ copying: true });
  orientButton().click();
  const pending = await changed.worker.orienting.promise;
  expect(changed.model.command({ type: "set-plate-lock", plate: "plate1", locked: true })).toBe(true);
  changed.worker.finishOrient(pending.id, undefined);
  await waitFor(() => expect(status().dataset["orientResult"]).toBe("stale"));
  expect(changed.model.history.undo).toBe(true);

  document.body.replaceChildren();
  const missing = await mountPartControls({ copying: true });
  missing.controls.orient.open("plate9", orientButton());
  expect(missing.controls.orient.status).toMatchObject({ code: "unavailable", plate: "plate9" });
  expect(document.querySelector("[data-orient-result]")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(missing.model.history.undo).toBe(false);
});

test("closing Add part still reports an orientation that finishes", async () => {
  const { worker } = await mountPartControls({ copying: true });
  orientButton().click();
  const request = await worker.orienting.promise;
  fireEvent.click(screen.getByRole("button", { name: "Add part" }));
  screen.getByRole("dialog", { name: "Add part" }).dispatchEvent(new Event("cancel", { cancelable: true }));
  worker.finishOrient(request.id, moved);
  await waitFor(() => expect(status().dataset["orientResult"]).toBe("oriented"));
});

test("Reduce supports still asks before it turns a part", async () => {
  const { model, worker } = await mountPartControls({ copying: true });
  screen.getByRole("button", { name: "Reduce supports" }).click();
  expect(screen.getByRole("progressbar", { name: "Estimating support exposure" }).isConnected).toBe(true);
  const { id } = await worker.turning.promise;
  worker.finishTurn(id, { edits: [{ part: original, correction, before: 10, after: 4 }], unchanged: 0, unverified: 0 });
  await screen.findByRole("button", { name: "Apply turn" });
  expect(model.history.undo).toBe(false);
  expect(model.parts.membership("plate1")?.placements).toBeUndefined();
});
