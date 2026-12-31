import { test } from "@playwright/test";
import { verifyInstalledEngineControls } from "./cad-engine-controls";
import { composedState } from "./composed-setup.config";

test("installed Workshop keeps engine defaults, design pins and permission separate", async ({ browser, baseURL }) => {
  const saved = process.env[composedState];
  if (!baseURL || !saved) throw new Error("The composed sandbox did not establish Host access");
  const context = await browser.newContext({ baseURL, storageState: JSON.parse(saved) });
  try {
    await verifyInstalledEngineControls(await context.newPage());
  } finally {
    await context.close();
  }
});
