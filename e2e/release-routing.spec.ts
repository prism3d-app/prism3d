import { expect, test } from "@playwright/test";
import { cadPath, expectNoCadOnPhone, startBlankDesign } from "./cad-page";
import { expectPrintQueue } from "./production-placeholder";
import { publishedUrl } from "./release-document";
import { groupLink, workspaceLink } from "./shell-navigation";
import { signIn } from "./sign-in";
import { openStep } from "./slicer-page";

test("the Host answers admitted Filament documents while keeping the app asset boundary", async ({ page }) => {
  await signIn(page);
  const pageResponse = await page.goto("/filament/catalog");
  expect(pageResponse?.status()).toBe(200);
  expect(pageResponse?.headers()["x-prism3d-document"]).toBe("host");
  await expect(page.getByRole("searchbox", { name: "Search the catalog" })).toBeVisible();
  const missing = await page.request.get("/filament/assets/missing-release-file.js");
  expect(missing.status()).toBe(404);
  expect(missing.headers()["x-prism3d-document"]).toBeUndefined();
});

test("the Projects gate admits canonical Workspace documents without exposing its assets or entry path", async ({
  page,
  request,
}) => {
  const bookmark = "/workspace/discover?from=bookmark";
  const signedOut = await request.get(bookmark, { maxRedirects: 0 });
  expect(signedOut.status()).toBe(302);
  expect(signedOut.headers()["location"]).toBe(`/login/return${bookmark}`);

  await signIn(page);
  const pageResponse = await page.goto(bookmark);
  expect(pageResponse?.status()).toBe(200);
  expect(pageResponse?.headers()["x-prism3d-document"]).toBe("host");
  await expect(
    page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Discover", exact: true }),
  ).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(bookmark);
  for (const [path, owner] of [
    ["/workspace/library/projects/not-a-project-id", "projects"],
    ["/projects/assets/missing.js", undefined],
    ["/_prism3d/release/projects", undefined],
  ] as const) {
    const response = await page.request.get(path);
    expect(response.status()).toBe(404);
    expect(response.headers()["x-prism3d-document"]).toBe(owner);
  }
});

test("retired Projects pages and unknown Workspace paths return 404", async ({ page, request }) => {
  await signIn(page);
  const paths = [
    "/library",
    "/projects/discover",
    "/workspace/slicer/more",
    "/workspace/uploads",
    "/workspace/uploads/a-plate",
  ];
  for (const session of [request, page.request]) {
    for (const path of paths) {
      expect((await session.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
    }
  }
});

test("CAD opens at its own address for a signed-in profile and fills the space beside the navigation", async ({
  page,
  request,
}) => {
  const signedOut = await request.get(cadPath, { maxRedirects: 0 });
  expect([signedOut.status(), signedOut.headers()["location"]]).toEqual([302, `/login/return${cadPath}`]);
  await signIn(page);
  await page.goto(cadPath);
  await expect(page).toHaveTitle("CAD · Prism3D");
  await startBlankDesign(page);
  await expectNoCadOnPhone(page, "/workspace/library");
});

test("a Slicer bookmark requires sign-in and keeps the device model across Workspace visits", async ({
  page,
  request,
}) => {
  const path = "/workspace/slicer";
  const denied = await request.get(path, { maxRedirects: 0 });
  expect([denied.status(), denied.headers()["location"]]).toEqual([302, `/login/return${path}`]);
  await signIn(page);
  await page.goto(path);
  await expect(page).toHaveTitle("Slicer · Prism3D");
  await openStep(page);
  const nav = page.getByRole("navigation", { name: "Main" });
  await (await workspaceLink(nav, "Library")).click();
  await page.getByRole("link", { name: "Return to Pyramid.step", exact: false }).click();
  await expect(page.getByRole("listitem").getByText("Pyramid", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const main = page.getByRole("main");
  await expect(main.getByRole("link", { name: "← Library" })).toHaveAttribute("href", "/workspace/library");
  await expect(main.getByRole("link", { name: "Slicer guide" })).toHaveAttribute("href", "/help/slicer/open-model");
  await expect(main.getByRole("button")).toHaveCount(0);
});

test("the frame, Settings and owner sections load the same Lit runtime", async ({ page }) => {
  await signIn(page);
  await page.goto("/settings?category=projects");
  await expect(page.getByRole("heading", { name: "Search providers" })).toBeVisible();
  const copies = await page.evaluate(() =>
    ["litHtmlVersions", "litElementVersions", "reactiveElementVersions"].map((name) => {
      const versions: unknown = Reflect.get(window, name);
      return Array.isArray(versions) ? versions.length : 0;
    }),
  );
  expect(copies).toEqual([1, 1, 1]);
});

test("the workflow-enabled Workshop mounts Print queue from its release document", async ({ page, request }) => {
  const bookmark = "/printers/queue?from=bookmark";
  const signedOut = await request.get(bookmark, { maxRedirects: 0 });
  expect(signedOut.status()).toBe(303);
  expect(new URL(signedOut.headers()["location"] ?? "", signedOut.url()).searchParams.get("next")).toBe(bookmark);
  await signIn(page);
  // Printers may still be reading when it appears. Help calls no API.
  await page.goto("/help");
  const nav = page.getByRole("navigation", { name: "Main" });
  const destination = await groupLink(nav, "Printers", "Print queue");
  await expect(destination).toHaveAttribute("href", "/printers/queue");
  const url = await publishedUrl(page, "@prism3d/production/page");
  expect(url).toBe("/assets/apps/production/elements/production-page.js");
  const api: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/") && !pathname.startsWith("/api/session/")) api.push(pathname);
  });
  const load = page.waitForResponse((response) => new URL(response.url()).pathname === url);
  await destination.click();
  expect((await load).ok()).toBe(true);
  const production = await expectPrintQueue(page);
  await expect(destination).toHaveAttribute("aria-current", "page");
  expect(api).toEqual([]);

  await (await workspaceLink(nav, "Library")).click();
  await expect(page).toHaveURL("/workspace/library");
  await expect(page.getByRole("main").getByRole("heading", { name: "Library", exact: true })).toBeVisible();

  await page.route(url, (route) => route.fulfill({ status: 503 }));
  expect((await page.goto(bookmark))?.status()).toBe(200);
  await expect(page.getByRole("main").getByRole("alert")).toBeVisible();
  await expect(production).toHaveCount(0);
  await expect(destination).toHaveAttribute("aria-current", "page");
  await page.unroute(url);
  await page.reload();
  await expectPrintQueue(page);
});

for (const [bookmark, heading] of [
  ["/printers/maintenance?from=bookmark", "Maintenance"],
  ["/printers/parts", "Parts & supplies"],
  ["/printers/timelapses?view=settings", "Capture settings"],
  ["/printers/queue?from=bookmark", "Print queue"],
] as const) {
  test(`sign-in returns to ${bookmark} and reload keeps that page`, async ({ page }) => {
    await page.goto(bookmark);
    expect(new URL(page.url()).searchParams.get("next")).toBe(bookmark);
    await page.getByRole("link", { name: "Continue with Sandbox" }).click();
    await expect(page).toHaveURL(bookmark);
    await expect(page.getByRole("main").getByRole("heading", { name: heading, exact: true })).toBeVisible();
    expect((await page.reload())?.status()).toBe(200);
    await expect(page.getByRole("main").getByRole("heading", { name: heading, exact: true })).toBeVisible();
  });
}

test("retired addresses return 404 and a missing asset never serves the release document", async ({
  request,
  page,
}) => {
  for (const path of ["/production", "/timelapses"]) {
    expect((await request.get(path, { maxRedirects: 0 })).status()).toBe(404);
  }
  const missing = "/assets/apps/printers/missing.js";
  expect((await request.get(missing, { maxRedirects: 0 })).status()).toBe(401);
  await signIn(page);
  expect((await page.request.get(missing, { maxRedirects: 0 })).status()).toBe(404);
});
