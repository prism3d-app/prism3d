import { expect, test } from "@playwright/test";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import type { Report } from "../../../apps/cad/web/src/elements/editor/engine-comparison";
import { userSession } from "../session";

test("the fixture comparison panel preserves the design and restores focus when kept", async ({ page }) => {
  await userSession(page);
  await page.setViewportSize({ width: 1000, height: 760 });
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  const drawing = page.getByRole("region", { name: "Design", exact: true });
  await expect(drawing).toHaveAttribute("aria-busy", "false");
  const more = page.getByRole("button", { name: "More" });
  await more.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Engines…" })).toHaveCount(0);
  await more.press("Escape");

  await page.evaluate(() => {
    const editor = document.querySelector<CadEditor>("cad-editor");
    if (!editor) throw new Error("The fixture editor is not open");
    const base = { id: "fixture.base", title: "Fixture base 1" };
    const next = { id: "fixture.next", title: "Fixture alternative 2" };
    const lifetime = new AbortController().signal;
    const report: Report = {
      ok: true,
      compatible: true,
      changes: [],
      cost: { adoptedBytes: 12, candidateBytes: 12, candidateMs: 1 },
    };
    editor.engineComparison = {
      choices: () => ({ capability: "Combining shapes", current: base, options: [base, next], lifetime }),
      compare: async () => ({ report: { ok: true, current: () => report, adopt: async () => undefined } }),
    };
  });
  await more.press("Enter");
  await page.getByRole("menuitem", { name: "Engines…" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Engines", exact: true })).toBeFocused();
  await page.getByRole("button", { name: "Fixture alternative 2" }).press("Enter");
  const panel = page.getByRole("complementary", { name: "Compare engines" });
  await expect(panel.getByRole("heading")).toBeFocused();
  await panel.getByRole("button", { name: "New", exact: true }).press("ArrowLeft");
  await expect(panel.getByRole("button", { name: "Current", exact: true })).toHaveAttribute("aria-pressed", "true");
  await panel.getByRole("button", { name: "Keep current" }).press("Enter");
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Engines", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await expect(page.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
});
