import { expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { mountAdd } from "./fixture";

test("a new spool asks only while its form differs from the one it opened with", async () => {
  const { user } = await mountAdd();
  const seller = await screen.findByRole("textbox", { name: "Purchased from" });
  expect(asksToLeave()).toBe(false);
  await user.type(seller, "E");
  expect(asksToLeave()).toBe(true);
  await user.clear(seller);
  expect(asksToLeave()).toBe(false);
});

test("a custom spool asks once its own values change", async () => {
  const { user } = await mountAdd("?custom");
  await user.click(await screen.findByRole("radio", { name: /blank/i }));
  const brand = await screen.findByRole("textbox", { name: "Brand" });
  expect(asksToLeave()).toBe(false);
  await user.type(brand, "Acme");
  expect(asksToLeave()).toBe(true);
});
