import { expect, test } from "@playwright/test";
import type { element } from "../../../apps/cad/web/src/elements/settings/settings";
import type { PreferenceSnapshot } from "../../../apps/cad/web/src/engines/preferences";
import { userSession } from "../session";

const current = { build: "fixture.base@1", name: "Fixture base", version: "1" };
const alternate = { build: "fixture.alternative@3", name: "Fixture alternative", version: "3" };
const fixed = { recommended: current.build, options: [current] };
const snapshot: PreferenceSnapshot = {
  revision: "1",
  preferences: { mode: "recommended", custom: {} },
  catalog: { solid: fixed, combine: { ...fixed, options: [current, alternate] }, sketch: fixed },
};

test("the fixture engine settings picker is operable with the keyboard and does not mount by default", async ({
  page,
}) => {
  await userSession(page);
  await page.goto("/workspace/cad");
  await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
  await expect(page.locator("cad-settings")).toHaveCount(0);
  await page.evaluate(async (initial) => {
    const specifier = "@prism3d/shared/runtime";
    const { runtimeFor }: typeof import("../../../shared/web/src/runtime") = await import(specifier);
    const runtime = runtimeFor(document);
    const session = runtime.session;
    if (!session) throw new Error("Missing CAD profile");
    const settings = await runtime.place("cad", "cad-settings");
    function isSettings(node: HTMLElement): node is InstanceType<typeof element> {
      return node.localName === "cad-settings" && "preferences" in node && "settings" in node;
    }
    if (!isSettings(settings)) throw new Error("Missing CAD settings publication");
    settings.settings = {
      session,
      visible: true,
      installed: [{ id: "cad", settingsSections: ["cad-settings"] }],
      ingressPath: "",
      standaloneFilament: false,
      climate: false,
      aiProviders: false,
      invoiceAi: false,
      returnUrl: new URL(location.href),
      reportAvailable() {},
      navigate() {},
    };
    let value = initial;
    settings.preferences = {
      read: async () => value,
      async save(profile, revision, preferences) {
        if (profile !== session || revision !== value.revision) return undefined;
        value = { ...value, revision: String(Number(revision) + 1), preferences };
        return value;
      },
    };
    document.body.prepend(settings);
  }, snapshot);

  const card = page.getByRole("region", { name: "Geometry engines" });
  await card.getByRole("button", { name: "Choose yourself" }).press("Enter");
  const opener = card.getByRole("button", { name: "Combining shapes engine: Fixture base 1" });
  await opener.press("Enter");
  const picker = page.getByRole("dialog", { name: "Combining shapes" });
  await expect(picker).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(opener).toBeFocused();
  await opener.press("Enter");
  const base = picker.getByRole("button", { name: "Fixture base 1" });
  await base.focus();
  await page.keyboard.press("ArrowDown");
  await expect(picker.getByRole("button", { name: "Fixture alternative 3" })).toBeFocused();
  await picker.getByRole("button", { name: "Fixture alternative 3" }).press("Enter");
  const next = card.getByRole("button", { name: "Combining shapes engine: Fixture alternative 3" });
  await expect(next).toBeVisible();
  await expect(next).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = await card.boundingBox();
  if (!bounds) throw new Error("The engine settings card is not laid out");
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
});
