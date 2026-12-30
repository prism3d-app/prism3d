import { expect, test } from "@playwright/test";
import { userSession } from "../session";

test("a sketch starts on an offset, tilted plane, reopens there, moves with undo and redo, and extrudes", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1024, height: 720 });
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).press("Enter");

  const chooser = page.getByRole("form", { name: "Choose a sketch plane" });
  await chooser.getByRole("button", { name: "XZ", exact: true }).press("Enter");
  await chooser.getByLabel("Offset").fill("30 deg");
  await chooser.getByLabel("Offset").press("Enter");
  await expect(chooser.getByRole("alert")).toBeVisible();
  await chooser.getByLabel("Offset").fill("12");
  await chooser.getByLabel("Tilt", { exact: true }).fill("30");
  const around = chooser.getByRole("group", { name: "Tilt around" });
  await around.getByRole("button", { name: "Z axis" }).press("Enter");
  await expect(around.getByRole("button", { name: "Z axis" })).toHaveAttribute("aria-pressed", "true");
  await info.attach("Offset and tilted sketch plane", { body: await page.screenshot(), contentType: "image/png" });
  await chooser.getByRole("button", { name: "Start sketch" }).press("Enter");

  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await expect(page.getByText("Moved XZ plane · Rectangle")).toBeVisible();
  await expect(page.getByText("Across: U · Up: V")).toBeVisible();
  await rectangle.getByLabel("Width").fill("24");
  await rectangle.getByLabel("Height").fill("16");
  await rectangle.getByLabel("Height").press("Enter");
  await expect(rectangle).toBeHidden();

  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await expect(rectangle.getByLabel("Corner U")).toHaveValue("0 mm");
  await page.getByRole("button", { name: "Sketch plane", exact: true }).press("Enter");
  const plane = page.getByRole("form", { name: "Sketch plane" });
  await expect(plane.getByText("Base plane: XZ")).toBeVisible();
  await expect(plane.getByLabel("Offset")).toHaveValue("12 mm");
  await expect(plane.getByLabel("Tilt", { exact: true })).toHaveValue("30 deg");
  await expect(plane.getByRole("button", { name: "Z axis" })).toHaveAttribute("aria-pressed", "true");
  await plane.getByLabel("Offset").press("Escape");
  await expect(plane).toBeHidden();
  await expect(rectangle).toBeVisible();

  await page.getByRole("button", { name: "Sketch plane", exact: true }).press("Enter");
  await plane.getByLabel("Offset").fill("20 mm");
  await plane.getByLabel("Tilt", { exact: true }).fill("90");
  await plane.getByRole("button", { name: "Use this plane" }).press("Enter");
  await expect(rectangle.getByLabel("Width")).toHaveValue("24 mm");
  await rectangle.getByRole("button", { name: "Finish sketch" }).press("Enter");
  await expect(rectangle).toBeHidden();

  // A rebuild disables Undo and Redo for a moment, so try again until the change shows.
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const redo = page.getByRole("button", { name: "Redo", exact: true });
  await expect(async () => {
    if (await redo.isDisabled()) await undo.click({ timeout: 1000 });
    await expect(redo).toBeEnabled({ timeout: 1000 });
  }).toPass();
  await page.getByRole("button", { name: "Sketch 1", exact: true }).press("Enter");
  await page.getByRole("button", { name: "Sketch plane", exact: true }).press("Enter");
  await expect(plane.getByLabel("Offset")).toHaveValue("12 mm");
  await expect(plane.getByLabel("Tilt", { exact: true })).toHaveValue("30 deg");
  await page.getByRole("button", { name: "Cancel sketch" }).press("Enter");
  await expect(plane).toBeHidden();
  await expect(async () => {
    if (await redo.isEnabled()) await redo.click({ timeout: 1000 });
    await expect(redo).toBeDisabled({ timeout: 1000 });
  }).toPass();

  await page.getByRole("button", { name: "Extrude", exact: true }).press("Enter");
  await page.getByRole("button", { name: /^Sketch 1/ }).press("Enter");
  const depth = page.getByRole("form", { name: "Extrude" }).getByLabel("Depth");
  await depth.fill("5 mm");
  await depth.press("Enter");
  await expect(page.getByRole("button", { name: "Extrude 1", exact: true })).toBeVisible();
  await expect(page.getByText("1 body", { exact: true })).toBeVisible();
});

test("a pointer picks the base plane and tilt axis, and a plane left in place offers its own axes", async ({
  page,
}) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  await page.getByRole("button", { name: "Sketch", exact: true }).click();
  const chooser = page.getByRole("form", { name: "Choose a sketch plane" });
  await chooser.getByRole("button", { name: "YZ", exact: true }).click();
  const around = chooser.getByRole("group", { name: "Tilt around" });
  await expect(around.getByRole("button", { name: "Y axis" })).toHaveAttribute("aria-pressed", "true");
  await around.getByRole("button", { name: "Z axis" }).click();
  await chooser.getByRole("button", { name: "Start sketch" }).click();
  await expect(page.getByText("YZ plane · Rectangle", { exact: true })).toBeVisible();
  await expect(page.getByText("Across: Y · Up: Z")).toBeVisible();

  await page.getByRole("button", { name: "Sketch plane", exact: true }).click();
  const plane = page.getByRole("form", { name: "Sketch plane" });
  await plane.getByLabel("Offset").fill("-4");
  await plane.getByRole("button", { name: "Use this plane" }).click();
  await expect(page.getByText("Moved YZ plane · Rectangle")).toBeVisible();
  const rectangle = page.getByRole("form", { name: "Rectangle" });
  await rectangle.getByLabel("Width").fill("10");
  await rectangle.getByLabel("Height").fill("6");
  await rectangle.getByRole("button", { name: "Finish sketch" }).click();
  await expect(page.getByRole("button", { name: "Sketch 1", exact: true })).toBeVisible();
});
