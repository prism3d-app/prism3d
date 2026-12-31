import { verifyRevolve } from "./cad-revolve";
import { test } from "./owner-session";

test("installed Workspace creates, reopens and undoes a new-body Revolve", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await verifyRevolve(page);
});
