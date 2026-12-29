import { expect, test } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { expectUnauthorized, signIn } from "./sign-in";
import { addStore, openStores, storesApi, storesPage, storesRegion } from "./stores-directory";

test("the Workshop shares saved stores between app visits and lets a member read, not manage, them", async ({
  page,
  browser,
}) => {
  const name = "Shared Parts Supply";
  const homepage = "https://parts.invalid/";
  await expectUnauthorized(page.request, [storesApi]);
  await signIn(page);
  await openStores(page);
  await addStore(page, name, homepage);
  for (const app of ["/", "/filament"]) {
    await page.goto(app);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await page.getByRole("link", { name: "Manage stores" }).click();
    await expect(storesRegion(page).getByRole("listitem", { name }).getByRole("link")).toHaveAttribute(
      "href",
      homepage,
    );
  }
  const visitor = await browser.newPage({ baseURL: new URL(page.url()).origin });
  try {
    await joinWorkshop(page, visitor, "Stores reader", storesPage);
    const directory = storesRegion(visitor);
    await expect(directory.getByRole("listitem", { name }).getByRole("link")).toHaveAttribute("href", homepage);
    await expect(directory.getByRole("button")).toHaveCount(0);
    const edit = await visitor.request.post(storesApi, {
      data: { id: "00000000-0000-4000-8000-000000000007", fields: { name: "Not allowed", homepage: null } },
      headers: { "X-Prism3D-Role": "admin" },
    });
    expect(edit.status()).toBe(403);
  } finally {
    await visitor.context().close();
  }
});
