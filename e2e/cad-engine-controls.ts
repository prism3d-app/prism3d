import { expect, type Page } from "@playwright/test";
import { serveEngineControls } from "./fixtures/cad-engine-controls";
import type * as Proof from "./fixtures/installed-engine-controls";

export async function verifyInstalledEngineControls(page: Page) {
  const path = await serveEngineControls(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  const design = page.getByRole("region", { name: "Design", exact: true });
  await expect(design).toHaveAttribute("aria-busy", "false");
  const more = page.getByRole("button", { name: "More" });
  const engines = page.getByRole("menuitem", { name: "Engines…" });
  await more.press("Enter");
  await expect(engines).toHaveCount(0);
  await more.press("Escape");
  await expect(page.locator("cad-settings")).toHaveCount(0);

  await page.evaluate(async (path) => {
    const { attach }: typeof Proof = await import(path);
    await attach();
  }, path);
  const saved = () =>
    page.evaluate(async (path) => {
      const { saved }: typeof Proof = await import(path);
      return saved();
    }, path);
  const original = await saved();
  expect(original.steps).toHaveLength(1);
  expect(original.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(original.pins).toEqual({ engine: "1".repeat(64), adapter: "2".repeat(64), extension: "3".repeat(64) });
  expect(original.compareCalls).toBe(0);
  const card = page.getByRole("region", { name: "Geometry engines" });
  await card.getByRole("button", { name: "Choose yourself" }).press("Enter");
  await card.getByRole("button", { name: "Combining shapes engine: Fixture base 1" }).press("Enter");
  const picker = page.getByRole("dialog", { name: "Combining shapes" });
  await picker.getByRole("button", { name: "Fixture base 1" }).press("ArrowDown");
  const alternative = picker.getByRole("button", { name: "Fixture alternative 2" });
  await expect(alternative).toBeFocused();
  await alternative.press("Enter");
  await expect(card.getByRole("button", { name: "Combining shapes engine: Fixture alternative 2" })).toBeFocused();
  const preferred = { ...original, preferredBuild: "fixture.alternative@2" };
  expect(await saved()).toEqual(preferred);
  await page.locator("cad-settings").evaluate((settings) => settings.remove());

  await page.setViewportSize({ width: 1000, height: 760 });
  await more.press("Enter");
  await engines.press("Enter");
  const heading = page.getByRole("heading", { name: "Engines", exact: true });
  await expect(heading).toBeFocused();
  await expect(page.getByRole("button", { name: "Fixture base 1", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "Fixture alternative 2", exact: true }).press("Enter");
  const panel = page.getByRole("complementary", { name: "Compare engines" });
  await expect(panel.getByText("No incompatible differences found")).toBeVisible();
  await expect(panel.getByText("8.000 mm³")).toBeVisible();
  await panel.getByRole("button", { name: "New", exact: true }).press("ArrowLeft");
  await expect(panel.getByRole("button", { name: "Current", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(panel.getByText("Showing the new result. Not part of your design yet.")).toBeVisible();
  expect(await saved()).toEqual({ ...preferred, compareCalls: 1 });

  await panel.getByRole("button", { name: "Use new engine" }).press("Enter");
  await expect(panel).toHaveCount(0);
  await expect(more).toBeFocused();
  await expect(design).toHaveAttribute("aria-busy", "false");
  const changed = await saved();
  expect(changed.digest).not.toBe(original.digest);
  expect(changed.pins).toEqual({ engine: "4".repeat(64), adapter: "5".repeat(64), extension: "6".repeat(64) });
  expect(changed.steps).toEqual(
    original.steps.map((step) => ({ ...step, input: { ...step.input, recipe: changed.digest } })),
  );
  expect(changed.preferredBuild).toBe(preferred.preferredBuild);

  await page.evaluate(async (path) => {
    const { withdraw }: typeof Proof = await import(path);
    withdraw();
  }, path);
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await undo.press("Enter");
  await expect.poll(saved).toEqual({ ...preferred, compareCalls: 1 });
  await expect(undo).toBeDisabled();
  await more.press("Enter");
  await engines.press("Enter");
  await expect(heading).toHaveCount(0);
  await expect(more).toBeFocused();
  expect(await saved()).toEqual({ ...preferred, compareCalls: 1 });
}
