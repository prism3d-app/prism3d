import { test } from "@playwright/test";
import { verifyInstalledCadOperation } from "./cad-operation";
import { composedState } from "./composed-setup.config";

test("installed Workshop bounds and recovers signed CAD fixture work without changing the design", async ({
  browser,
  baseURL,
}) => {
  const saved = process.env[composedState];
  if (!baseURL || !saved) throw new Error("The composed sandbox did not establish Host access");
  const context = await browser.newContext({ baseURL, storageState: JSON.parse(saved) });
  try {
    await verifyInstalledCadOperation(await context.newPage());
  } finally {
    await context.close();
  }
});
