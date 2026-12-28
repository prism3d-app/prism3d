import { expect, type Locator, type TestInfo } from "@playwright/test";

/** Ask the browser, not the element under test, whether this process can render WebGL2. */
export async function canCheckPixels(view: Locator, browser: string, info: TestInfo) {
  const available = await view.page().evaluate(() => {
    const probe = document.createElement("canvas").getContext("webgl2");
    if (!probe || probe.isContextLost()) return false;
    probe.getExtension("WEBGL_lose_context")?.loseContext();
    return true;
  });
  if (available) await expect(view.getByRole("status")).toHaveCount(0);
  else {
    expect(browser, "The pinned comparison browser must render the model").toBe("firefox");
    info.annotations.push({
      type: "pixels unverified",
      description: "The browser declined WebGL2 on an independent canvas.",
    });
  }
  return available;
}
