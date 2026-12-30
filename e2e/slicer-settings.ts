import { expect, type Page, type Request, type Worker } from "@playwright/test";

/** Real release still has an empty trusted engine list. Merely viewing it must not start an engine. */
export async function checkBrowserEngineSettings(page: Page) {
  const activity: string[] = [];
  const request = (value: Request) => {
    const path = new URL(value.url()).pathname;
    if (path === "/api/slicer/browser-engines") activity.push(value.method());
    else if (path.startsWith("/api/slicer/") || /\.(?:wasm|worker\.js)$/.test(path)) activity.push(path);
  };
  const worker = (value: Worker) => {
    activity.push(value.url());
  };
  page.on("request", request);
  page.on("worker", worker);
  try {
    const categories = page.getByRole("navigation", { name: "Settings categories" });
    const category = categories.getByRole("link", { name: "Slicer", exact: true });
    await expect(category).toBeVisible();
    expect(activity).toEqual([]);
    await category.press("Enter");
    const panel = page.getByRole("region", { name: "Browser engines" });
    await expect(panel.getByText(/No browser engines are available here/)).toBeVisible();
    await expect(panel.getByRole("switch")).toHaveCount(0);
    expect(activity).toEqual(["GET"]);
    await panel.getByRole("button", { name: "Learn more" }).press("Enter");
    const help = page.getByRole("dialog", { name: "Help" });
    await expect(help.getByRole("link", { name: "Open in Help" })).toHaveAttribute(
      "href",
      "/help/slicer/browser-engines",
    );
    await help.getByRole("button", { name: "Close help" }).press("Enter");
  } finally {
    page.off("request", request);
    page.off("worker", worker);
  }
}
