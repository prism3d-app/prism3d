import { expect, test } from "@playwright/test";
import { verifyBudget } from "../figma/check";
import { checkControls } from "../figma/controls";

test("the start screen and editor use the Figma actions and chip", { tag: "@chromium" }, async ({ page }) => {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
  await page.goto("/workspace/cad");
  const blank = page.getByRole("button", { name: "Blank design" });
  await checkControls(page, "cad-start", {
    primary: blank,
    secondary: page.getByRole("button", { name: "From this device" }),
  });
  await blank.click();
  await expect(page.getByRole("complementary", { name: "Steps" })).toBeVisible();
  await checkControls(page, "cad-editor", {
    secondary: page.getByRole("button", { name: "Open…" }),
    chip: [page.getByRole("button", { name: "Hide steps" })],
  });
});

test("CAD agrees with the Figma difference budget", { tag: "@chromium" }, verifyBudget);
