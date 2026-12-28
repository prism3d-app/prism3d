import { expect, type Page } from "@playwright/test";

export async function expectPrivateSlicer(page: Page) {
  const response = await page.request.get("/api/slicer", {
    headers: { "X-Prism3D-Profile": "72224391-68ec-417c-9dd4-c94f3e47e646", "X-Prism3D-Role": "admin" },
  });
  expect(response.status()).toBe(401);
}

export async function expectEmptySlicer(page: Page) {
  // The same Caddy admission protects Projects and its optional Slicer owner.
  // Database recovery may still be running when Library becomes available.
  await expect
    .poll(
      async () => {
        const result = await page.request.get("/api/slicer", {
          headers: { "X-Prism3D-Profile": "not-a-profile", "X-Prism3D-Role": "unknown" },
        });
        return { status: result.status(), content: await result.json() };
      },
      { timeout: 45_000 },
    )
    .toEqual({ status: 200, content: { state: "empty", installed: [] } });
}

/** Read the real Projects Settings API with the package's verified session. */
export async function expectDefaultLocalLibrary(page: Page) {
  await expectEmptySlicer(page);
  const response = await page.request.get("/api/projects/storage/settings");
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({
    can_add_s3: false,
    locations: expect.arrayContaining([
      expect.objectContaining({
        name: "Workshop Library",
        kind: "filesystem",
        is_default: true,
        available: true,
        external: null,
      }),
    ]),
  });
}
