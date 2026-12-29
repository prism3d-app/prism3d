import { expect, test } from "@playwright/test";
import { addSpare, openSpare } from "./printers-parts-flow";
import { signIn } from "./sign-in";

test("the Workshop keeps a manually added spare and its storage location across visits", async ({ page }) => {
  await signIn(page);
  const name = "Workshop spare nozzle";
  await addSpare(page, name);
  await openSpare(page, name);
  await expect(page.getByRole("region", { name: "Details" }).getByText("Bin C", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Recent changes" }).getByText("Added with 2", { exact: true }),
  ).toBeVisible();
});
