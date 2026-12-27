import { expect, test } from "bun:test";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { calibrated, empty, post, preview, visit } from "./fixture";

test("a moved corner asks until it is moved back or its area is saved", async () => {
  const plate = await visit();
  await plate.click("Calibration");
  expect(asksToLeave(plate.doc)).toBe(false);
  await plate.arrow(1, "ArrowRight");
  expect(asksToLeave(plate.doc)).toBe(true);
  await plate.click("Check plate");
  expect(asksToLeave(plate.doc)).toBe(false);
  await plate.click("Calibration");
  await plate.arrow(1, "ArrowRight");
  plate.save({ ...calibrated, revision: "third" });
  await plate.click("Save area");
  await plate.actionStatus("area");
  expect(asksToLeave(plate.doc)).toBe(false);
});

test("a new reference asks once it is named or inspected", async () => {
  const plate = await visit(empty);
  plate.reply(post, preview);
  await plate.click("Take new photo");
  await plate.ui.findByRole("img", { name: "New plate photo" });
  expect(asksToLeave(plate.doc)).toBe(false);
  await plate.setName("Daylight");
  expect(asksToLeave(plate.doc)).toBe(true);
  await plate.setName("");
  expect(asksToLeave(plate.doc)).toBe(false);
  await plate.inspect();
  expect(asksToLeave(plate.doc)).toBe(true);
});
