import { expect, test } from "@playwright/test";
import { reducedSandbox } from "./composed-sandbox";
import { verifyWorkshopDatabases } from "./owner-database";
import { expectEmptySlicer } from "./projects-release-storage";
import { releaseManifest } from "./release-document";
import { groupLink, workspaceButton, workspaceLink } from "./shell-navigation";
import { setUpWorkshop, setupCode } from "./sign-in";

test("the reduced Workshop omits Print queue and keeps the destinations it installed", async ({
  page,
  baseURL,
}, info) => {
  const sandbox = reducedSandbox(info.project.name);
  expect(baseURL).toBe(sandbox.baseURL);
  const projects = sandbox.profile === "without-workflow";
  const expectedApps = [
    "printers",
    "filament",
    ...(projects ? ["projects", "cad", "slicer"] : []),
    "automations",
    "help",
    "settings",
  ];
  const omittedRequests: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (
      pathname.startsWith("/api/production/") ||
      pathname.startsWith("/assets/apps/production/") ||
      (!projects && (pathname.startsWith("/api/projects/") || pathname.startsWith("/projects/assets/")))
    ) {
      omittedRequests.push(pathname);
    }
  });
  await setUpWorkshop(page, setupCode(sandbox.project));
  if (sandbox.profile !== "without-projects") await expectEmptySlicer(page);
  verifyWorkshopDatabases(sandbox.profile);
  const nav = page.getByRole("navigation", { name: "Main" });
  async function expectSelection() {
    await expect(nav.getByRole("link", { name: "Print queue", exact: true, includeHidden: true })).toHaveCount(0);
    expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual(expectedApps);
    const map = JSON.parse((await page.locator('script[type="importmap"]').textContent()) ?? "{}");
    const omitted = projects ? ["production"] : ["production", "projects", "cad", "slicer"];
    expect(Object.keys(map.imports).filter((key) => omitted.includes(key.split("/")[1] ?? ""))).toEqual([]);
  }
  await expectSelection();
  await page.getByRole("link", { name: "Help", exact: true }).click();
  const help = page.getByRole("main");
  await expect(help.getByRole("region")).toHaveCount(expectedApps.length);
  await expect(help.getByRole("list")).toHaveCount(expectedApps.length);
  await expect(help.getByRole("region", { name: "Automations" }).getByRole("link")).toHaveAttribute(
    "href",
    "/help/automations/automations",
  );
  await expect(help.getByRole("region", { name: "Print queue" })).toHaveCount(0);
  await expect(help.getByRole("region", { name: "Library" })).toHaveCount(projects ? 1 : 0);
  await (await groupLink(nav, "Filament", "My spools")).click();
  await expect(page.getByRole("searchbox", { name: "Find a spool" })).toBeVisible();
  await expectSelection();
  if (projects) {
    await (await workspaceLink(nav, "Library")).click();
    await expect(page).toHaveURL("/workspace/library");
    await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
    await expectSelection();
  } else {
    await expect(workspaceButton(nav)).toHaveCount(0);
    await expect(nav.getByRole("link")).toHaveCount(3);
    for (const name of ["CAD", "Slicer"]) {
      await expect(nav.getByRole("link", { name, exact: true, includeHidden: true })).toHaveCount(0);
    }
    await page.goto("/settings?category=projects");
    const categories = page.getByRole("navigation", { name: "Settings categories" });
    await expect(categories.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
    await expect(categories.getByRole("link", { name: "Library" })).toHaveCount(0);
    await categories.getByRole("link", { name: "Storage" }).click();
    await expect(page.getByRole("button", { name: "Check all" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "New projects" })).toHaveCount(0);
    expect((await page.request.get("/workspace/library", { maxRedirects: 0 })).status()).toBe(404);
    expect((await page.request.get("/workspace/cad", { maxRedirects: 0 })).status()).toBe(404);
    expect((await page.request.post("/api/ai/cad/turn", { data: {}, maxRedirects: 0 })).status()).toBe(404);
    expect((await page.request.get("/workspace/slicer", { maxRedirects: 0 })).status()).toBe(404);
    expect((await page.request.get("/api/projects/health", { maxRedirects: 0 })).status()).toBe(404);
  }
  expect(omittedRequests).toEqual([]);
  for (const path of ["/printers/queue", "/printers/queue/uploads", "/printers/queue/uploads/a-plate"]) {
    expect((await page.request.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
  }
  expect((await page.request.get("/api/production/queue", { maxRedirects: 0 })).status()).toBe(404);
});
