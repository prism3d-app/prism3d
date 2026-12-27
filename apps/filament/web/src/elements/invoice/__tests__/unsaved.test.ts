import { expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { button, choose, IMPORT, open, openReview, pageTitle, REVIEW, type Routes } from "./fixture";

async function importAs(answer: Routes[string]) {
  const { user } = await openReview({ [IMPORT]: answer });
  await user.click(button("Choose arrival"));
  await user.click(button(/^On order|^Not yet|order/i));
  await pageTitle("Check and import");
  expect(asksToLeave()).toBe(true);
  await user.click(button(/^Import/));
}

test("an invoice asks from its review, and Cancel gives it up", async () => {
  await openReview();
  expect(asksToLeave()).toBe(true);
  expect(screen.getByRole("link", { name: "Cancel" }).dataset["discard"]).toBe("");
});

test("an invoice that is not chosen or could not be read has nothing to lose", async () => {
  const { user } = await open({ [REVIEW]: { status: 422, body: { error: "Unreadable", code: "unreadable" } } });
  expect(asksToLeave()).toBe(false);
  await choose(user);
  await screen.findByRole("button", { name: "Choose another file" });
  expect(asksToLeave()).toBe(false);
});

test("a refused import still asks", async () => {
  await importAs({ status: 422, body: { error: "Refused" } });
  await pageTitle("Import was not saved");
  expect(asksToLeave()).toBe(true);
});

test("an import that may have been saved does not ask", async () => {
  await importAs({ status: 500, body: {} });
  await pageTitle("Import not confirmed");
  expect(asksToLeave()).toBe(false);
});
