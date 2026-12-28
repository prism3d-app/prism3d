import { expect, type FullConfig } from "@playwright/test";
import { chromiumForSetup } from "./chromium-for-setup";
import { connection } from "./place-sensors";
import { required } from "./required";
import { expectUnauthorized, setUpWorkshop, setupCode } from "./sign-in";

/** Exercise the fresh installation before any test can create data or sign in. */
export default async function globalSetup(config: FullConfig) {
  const baseURL = required(config.projects[0]?.use.baseURL, "a sandbox URL");
  const code = setupCode();
  const browser = await chromiumForSetup();
  try {
    const page = await browser.newPage({ baseURL });
    const headers = { "X-Prism3D-Role": "admin", "X-Prism3D-Profile": "d4464fe5-f670-41c5-a3a0-becd71e938ff" };
    await expectUnauthorized(
      page.request,
      [
        "/api/printers",
        "/api/filament/spools",
        "/api/filament/trusted-proxies",
        "/api/projects/library",
        "/api/projects/storage/settings",
        "/api/connected-accounts/prusa",
        "/api/printers/prusa-connect",
        connection,
        `${connection}/devices`,
      ],
      headers,
    );
    const data = { kind: "shelf", name: "Forbidden", columns: 2, rows: 12 };
    const refused = await page.request.post("/api/filament/places", { headers, data, maxRedirects: 0 });
    expect(refused.status()).toBe(401);
    const binding = await page.request.put("/api/filament/place-climate/ABC", { headers, data: {}, maxRedirects: 0 });
    expect(binding.status()).toBe(401);

    await setUpWorkshop(page, code);
    await expect(page.getByRole("heading", { name: "No printers yet" })).toBeVisible();
    const inventory = await page.request.get("/api/filament/places");
    expect(inventory.status()).toBe(200);
    expect((await inventory.json()).places).not.toContainEqual(expect.objectContaining({ name: data.name }));
    await page.goto("/workspace/library");
    await expect(page.getByRole("heading", { name: "No saved projects yet" })).toBeVisible();
    await page.goto("/workspace/discover");
    await expect(page.getByRole("heading", { name: "Discover needs a search provider" })).toBeVisible();
    await page.goto("/settings?category=projects");
    await expect(page.getByRole("heading", { name: "Search providers" })).toBeVisible();
  } finally {
    await browser.close();
  }
}
