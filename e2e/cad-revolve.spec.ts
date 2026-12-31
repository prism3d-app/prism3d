import { test } from "@playwright/test";
import { verifyRevolve } from "./cad-revolve";
import { composedState } from "./composed-setup.config";

test("installed Workshop creates, reopens and undoes a new-body Revolve", async ({ browser, baseURL }) => {
  const saved = process.env[composedState];
  if (!baseURL || !saved) throw new Error("The composed sandbox did not establish Host access");
  const context = await browser.newContext({
    baseURL,
    storageState: JSON.parse(saved),
    viewport: { width: 1440, height: 900 },
  });
  try {
    await verifyRevolve(await context.newPage());
  } finally {
    await context.close();
  }
});
