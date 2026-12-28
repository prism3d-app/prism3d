import { test } from "@playwright/test";
import { verifyBudget } from "../figma/check";
import { checkControls } from "../figma/controls";
import { userSession } from "../session";

test("the device picker and recovery card use the shared actions", async ({ page }) => {
  await userSession(page);
  await page.goto("/workspace/slicer");
  await checkControls(page, "slicer-page", {
    secondary: page.getByRole("button", { name: "From this device" }),
  });
  await page
    .getByLabel("Device file")
    .setInputFiles({ name: "damaged.stl", mimeType: "model/stl", buffer: Buffer.alloc(0) });
  await checkControls(page, "slicer-page", {
    primary: page.getByRole("button", { name: "Choose another file" }),
  });
});

test("Slicer agrees with the Figma difference budget", verifyBudget);
