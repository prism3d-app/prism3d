import { expect, test } from "@playwright/test";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";
import { chooseRevolve, ready, sketchRevolve, verifyRevolve } from "../../cad-revolve";
import { userSession } from "../session";

test("Revolve checks the exact angle, preserves cancelled edits and undoes one native step", async ({ page }) => {
  await userSession(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await verifyRevolve(page);
});

test("Revolve captures the angular handle and commits on release", async ({ page }) => {
  await userSession(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/workspace/cad");
  await sketchRevolve(page);
  await chooseRevolve(page);
  const handle = page.getByRole("button", { name: "Revolve angle handle" });
  // The first preview fits the camera, which moves the projected handle.
  await expect
    .poll(() =>
      page.locator("viewport-view").evaluate((view: ViewportView) => view.bodies.some((body) => body.translucent)),
    )
    .toBe(true);
  await handle.hover();
  const rect = await handle.boundingBox();
  if (!rect) throw new Error("Revolve arc has no handle");
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 27, y + 53, { steps: 4 });
  const angle = page.getByRole("form", { name: "Revolve" }).getByLabel("Angle");
  await expect(angle).not.toHaveValue("90 deg");
  await expect(page.getByRole("button", { name: "Revolve 1", exact: true })).toHaveCount(0);
  await page.mouse.up();
  await expect(page.getByRole("button", { name: "Revolve 1", exact: true })).toBeVisible();
  await ready(page);
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});
