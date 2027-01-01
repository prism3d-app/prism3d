import { expect, test } from "@playwright/test";
import { openSettings } from "./fixture";

const endpoint = "**/api/settings/stores";
const layer = {
  id: "00000000-0000-4000-8000-000000000001",
  name: "Layer Supply",
  homepage: "https://layers.invalid/shop",
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected an object");
  // Checked that the JSON value is an object; its properties still have unknown types.
  return value as Record<string, unknown>;
}

function submitted(value: unknown) {
  const { id, separate_from: separateFrom, fields } = object(value);
  const { name, homepage } = object(fields);
  if (typeof id !== "string" || typeof name !== "string" || typeof homepage !== "string") {
    throw new Error("Expected a Stores submission with a filled-in draft");
  }
  return { id, separateFrom, name, homepage };
}

test("a member gets the view-only directory even through an Admin editor address", async ({ page }) => {
  await page.route(endpoint, (route) => route.fulfill({ json: [layer] }));
  const unexpected = await openSettings(page);
  await page.getByRole("link", { name: "View stores" }).click();
  const directory = page.getByRole("region", { name: "Stores" });
  const homepage = directory.getByRole("listitem", { name: layer.name }).getByRole("link");
  await expect(homepage).toHaveAttribute("href", layer.homepage);
  await expect(homepage).toHaveAttribute("rel", "noopener noreferrer");
  await expect(directory.locator('[data-state="read-only"]')).toBeVisible();
  await expect(directory.getByRole("button")).toHaveCount(0);

  await page.goto(`/settings?view=stores&action=archive&store=${layer.id}`);
  await expect(directory.getByRole("listitem", { name: layer.name })).toBeVisible();
  await expect(directory.getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "General", exact: true }).first()).toHaveAttribute(
    "href",
    "/settings#stores",
  );
  expect(unexpected).toEqual([]);
});

test("an unavailable list is not shown as empty and can be retried", async ({ page }) => {
  let ready = false;
  await page.route(endpoint, (route) => (ready ? route.fulfill({ json: [] }) : route.fulfill({ status: 503 })));
  const unexpected = await openSettings(page, "admin");
  await page.getByRole("link", { name: "Manage stores" }).click();
  const directory = page.getByRole("region", { name: "Stores" });
  await expect(directory.getByRole("alert")).toHaveAttribute("data-code", "read_failed");
  await expect(directory.getByRole("button", { name: "Add store" })).toHaveCount(0);
  ready = true;
  await directory.getByRole("button", { name: "Retry" }).click();
  await expect(directory.getByRole("button", { name: "Add store" })).toBeVisible();
  await expect(directory.getByRole("listitem")).toHaveCount(0);
  await expect(directory.getByRole("alert")).toHaveCount(0);
  expect(unexpected).toEqual([]);
});

test("failed create preserves the draft and Retry reuses the original submission", async ({ page }) => {
  let available = false;
  let rows: unknown[] = [];
  const posts: unknown[] = [];
  await page.route(endpoint, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: rows });
    const body: unknown = route.request().postDataJSON();
    const { id, name, homepage } = submitted(body);
    posts.push(body);
    if (!available) return route.fulfill({ status: 503 });
    rows = [{ id, name, homepage }];
    return route.fulfill({ json: { kind: "saved" } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  const unexpected = await openSettings(page, "admin");
  const manage = page.getByRole("link", { name: "Manage stores" });
  expect((await manage.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await manage.press("Enter");
  const directory = page.getByRole("region", { name: "Stores" });
  await directory.getByRole("button", { name: "Add store" }).press("Enter");
  const editor = page.getByRole("region", { name: "Add store" });
  await expect(editor).toBeFocused();
  const name = editor.getByLabel("Name", { exact: true });
  const homepage = editor.getByLabel("Homepage (optional)");
  await name.fill("Print Depot");
  await homepage.fill("https://depot.invalid");
  await editor.getByRole("button", { name: "Add store" }).press("Enter");
  await expect(editor.getByRole("alert")).toHaveAttribute("data-code", "save_failed");
  await expect(name).toHaveValue("Print Depot");
  await expect(homepage).toHaveValue("https://depot.invalid");
  available = true;
  await editor.getByRole("button", { name: "Retry" }).press("Enter");
  await expect(directory.getByRole("listitem", { name: "Print Depot" })).toBeInViewport();
  expect(posts).toEqual([
    {
      id: expect.any(String),
      fields: { name: "Print Depot", homepage: "https://depot.invalid" },
      separate_from: null,
    },
    posts[0],
  ]);
  expect(unexpected).toEqual([]);
});

test("the similar store warning identifies the match and offers use or intentional separation", async ({ page }) => {
  let rows = [layer];
  await page.route(endpoint, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: rows });
    const { id, name, homepage, separateFrom } = submitted(route.request().postDataJSON());
    if (separateFrom !== layer.id) {
      return route.fulfill({ json: { kind: "similar", store: layer, same_homepage: true } });
    }
    rows = [...rows, { id, name, homepage }];
    return route.fulfill({ json: { kind: "saved" } });
  });
  const unexpected = await openSettings(page, "admin");
  await page.getByRole("link", { name: "Manage stores" }).click();
  const directory = page.getByRole("region", { name: "Stores" });
  const editor = page.getByRole("region", { name: "Add store" });
  for (const action of ["Use Layer Supply", "Add as a separate store"]) {
    await directory.getByRole("button", { name: "Add store" }).click();
    await editor.getByLabel("Name", { exact: true }).fill("Layer Supply EU");
    await editor.getByLabel("Homepage (optional)").fill(layer.homepage);
    await editor.getByRole("button", { name: "Add store" }).click();
    await expect(editor.getByRole("status")).toHaveAttribute("data-code", "similar_store");
    await editor.getByRole("button", { name: action }).click();
  }
  await expect
    .poll(() =>
      directory.getByRole("listitem").evaluateAll((items) => items.map((row) => row.getAttribute("aria-label"))),
    )
    .toEqual(["Layer Supply", "Layer Supply EU"]);
  expect(unexpected).toEqual([]);
});
