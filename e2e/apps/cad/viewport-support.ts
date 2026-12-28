import { expect, type Locator } from "@playwright/test";

/** Headless engines may decline WebGL2. Still require the usable, explicit fallback in that case. */
export async function hasGraphics(view: Locator, browser: string) {
  const actual = await view.locator("canvas").evaluate((canvas: HTMLCanvasElement) => {
    const context = canvas.getContext("webgl2");
    return Boolean(context && !context.isContextLost());
  });
  const notice = view.getByRole("status");
  if (actual) await expect(notice).toHaveCount(0);
  else {
    await expect(notice).toHaveText("3D preview is unavailable.");
    expect(browser, "The pinned comparison browser must render the model").toBe("firefox");
  }
  return actual;
}
