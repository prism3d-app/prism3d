import { afterEach, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/dom";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { leaving } from "../../../../../../../shared/web/src/unsaved";
import { cleanup, click, clickCard, details, hinge, input, post, setup } from "./fixture";

afterEach(cleanup);
const asks = (expected: boolean) => waitFor(() => expect(asksToLeave()).toBe(expected));

test("editing a design asks only while its details differ from the saved ones", async () => {
  setup({ items: [hinge] });
  await clickCard("Hinge");
  await click("Edit details");
  await screen.findByRole("form", { name: "Edit personal details" });
  expect(asksToLeave()).toBe(false);
  input("Private note", "Try a longer pin");
  await asks(true);
  input("Private note", details.notes ?? "");
  await asks(false);
});

test("a saved link asks once its prefilled details change, and Cancel leaves without asking", async () => {
  const url = "https://example.com/clamp";
  setup({
    address: "/workspace/designs?new=link",
    context: { bookmark: { title: "Clamp", url } },
    history: { projectEntry: "a" },
  });
  await screen.findByRole("form", { name: "Save a link" });
  expect(asksToLeave()).toBe(false);
  input("Title", "Bench clamp");
  await asks(true);
  let left = 0;
  const count = () => {
    left += 1;
  };
  window.addEventListener(leaving, count);
  await click("Cancel");
  window.removeEventListener(leaving, count);
  expect(left).toBe(1);
});

test("an idea whose save was not confirmed still asks", async () => {
  setup({ routes: { [post]: { status: 503 } } });
  await click("Add a design");
  await click("Write an idea");
  await screen.findByRole("form", { name: "Start with an idea" });
  input("Title", "Hinge");
  await click("Save idea");
  await screen.findByRole("button", { name: "Retry save" });
  expect(asksToLeave()).toBe(true);
});
