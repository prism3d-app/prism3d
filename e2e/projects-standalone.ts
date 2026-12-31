import { expect, type Locator, type Page, test } from "@playwright/test";
import { cadPath, expectNoCadOnPhone, startBlankDesign } from "./cad-page";
import { leavePrompt } from "./leave-prompt";
import { enroll } from "./owner-passkey";
import { expectDefaultLocalLibrary, expectPrivateSlicer } from "./projects-release-storage";
import { releaseManifest } from "./release-document";
import { samePage } from "./same-page";
import { destinations, workspaceButton, workspaceLink } from "./shell-navigation";
import { expectLogin, expectUnauthorized } from "./sign-in";
import { checkStandaloneTarget } from "./slice-target";
import { checkBuildVolume } from "./slicer-build-volume";
import { openEarlierFromLibrary } from "./slicer-library";
import { checkSlicerConversion, checkSlicerDeviceSave, checkSlicerLibrarySave } from "./slicer-library-save";
import { checkPartHistory, checkPlateHistory, openStep } from "./slicer-page";
import { checkBrowserEngineSettings } from "./slicer-settings";
import { previewDeviceSpeed } from "./slicer-speed";
import { previewDeviceFilaments, previewEarlierToolpath, previewFromDevice } from "./slicer-toolpath";

const library = "/workspace/library";
const discover = "/workspace/discover";
const intake = "/workspace/library/import";
const settings = "/settings?category=projects";

async function openImportHelp(page: Page) {
  const help = page.getByRole("link", { name: "Help", exact: true });
  await help.click();
  await expect(page).toHaveURL("/help");
  await expect(page.getByRole("heading", { name: "Help", level: 1 })).toBeVisible();
  await expect(page.getByRole("main").getByRole("region")).toHaveCount(5);
  await expect(help).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", { name: "Print queue" })).toHaveCount(0);
  const topics = page.getByRole("region", { name: "Library" }).getByRole("listitem");
  await expect(topics.locator('a[href="/help/projects/print-uploads"]')).toHaveCount(0);
  await topics.locator('a[href="/help/projects/import"]').click();
  await expect(page).toHaveURL("/help/projects/import");
  await expect(page.getByRole("article")).toBeVisible();
}

/** Returning through Workspace shows the open design without restarting its worker. */
async function leaveDesignRunning(page: Page, nav: Locator) {
  const libraryBookmark = page.url();
  const same = samePage(page);
  const cad = await workspaceLink(nav, "CAD");
  await cad.click();
  await expect(page).toHaveURL(cadPath);
  await expect(page).toHaveTitle("CAD · Workspace by Prism3D");
  await startBlankDesign(page);
  const workers = page.workers();
  expect(workers).toHaveLength(1);

  await (await workspaceLink(nav, "Library")).click();
  await expect(page).toHaveURL(libraryBookmark);
  const design = page.getByRole("region", { name: "Design", exact: true });
  await expect(design).toHaveCount(0);
  await expect(cad).not.toHaveAttribute("aria-current");
  expect(page.workers()).toEqual(workers);

  await cad.click();
  await expect(page).toHaveURL(cadPath);
  await expect(cad).toHaveAttribute("aria-current", "page");
  await expect(design).toHaveAttribute("aria-busy", "false");
  expect(page.workers()).toEqual(workers);
  same();
}

async function checkStorageHelp(page: Page) {
  const storage = page.getByRole("region", { name: "Storage locations" });
  const more = storage.getByRole("button", { name: "Learn more" });
  await more.press("Enter");
  const panel = page.getByRole("dialog", { name: "Help" });
  await expect(panel.getByRole("article")).toBeVisible();
  await expect(panel.getByRole("link", { name: "Open in Help" })).toHaveAttribute(
    "href",
    "/help/projects/storage-locations",
  );
  await panel.getByRole("button", { name: "Close help" }).click();
  await expect(more).toBeFocused();
}

async function enterWorkspace(page: Page) {
  const code = process.env["PROJECTS_SETUP_CODE"];
  if (!code) throw new Error("Use the disposable Projects host fixture with its setup code.");
  const forged = { "X-Prism3D-Role": "admin", "X-Prism3D-Profile": "72224391-68ec-417c-9dd4-c94f3e47e646" };
  await expectUnauthorized(
    page.request,
    ["/api/projects/library", "/projects/assets/apps/projects/help/index.json", "/api/session/permissions"],
    forged,
  );
  await expectPrivateSlicer(page);

  for (const path of ["/library", "/workspace/slicer/more", "/workspace/designs"]) {
    expect((await page.request.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
  }

  await expectLogin(page, `${library}?from=saved-link`);
  await expect(page).toHaveTitle("Sign in · Workspace by Prism3D");
  await expect(page.getByText("Workspace by Prism3D", { exact: true })).toBeVisible();
  await enroll(page, "Set up", "Ada", code);
  await expect(page).toHaveURL(`${library}?from=saved-link`);
  await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
  await expectDefaultLocalLibrary(page);
  await checkStandaloneTarget(page);

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();
  await expect(page).toHaveURL("/workspace");
  await expect(page).toHaveTitle("Library · Workspace by Prism3D");
  await expect(page.getByRole("button", { name: "About Workspace" })).toBeVisible();

  const nav = page.getByRole("navigation", { name: "Main" });
  await expect(workspaceButton(nav)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => destinations(nav)).toEqual([library, discover, cadPath, "/workspace/slicer"]);
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual([
    "projects",
    "cad",
    "slicer",
    "help",
    "settings",
  ]);
  for (const path of [
    "/printers/queue",
    "/printers/queue/uploads",
    "/printers/queue/uploads/a-plate",
    "/workspace/uploads",
  ]) {
    expect((await page.request.get(path, { maxRedirects: 0 })).status(), path).toBe(404);
  }
  return nav;
}

test("standalone Workspace uses verified identity, its own brand and Settings sections", async ({
  browserName,
  page,
}, info) => {
  const nav = await enterWorkspace(page);
  const same = samePage(page);
  await (await workspaceLink(nav, "Slicer")).click();
  await expect(page).toHaveURL("/workspace/slicer");
  await openStep(page);
  await checkPlateHistory(page);
  await checkPartHistory(page);
  await page.getByRole("button", { name: "Open…" }).click();
  await openImportHelp(page);
  await (await workspaceLink(nav, "Library")).click();
  await page.getByRole("main").getByRole("link", { name: "Add to Library", exact: true }).click();
  await expect(page).toHaveURL(intake);
  await page.getByRole("button", { name: "Write an idea" }).click();
  const title = page.getByRole("textbox", { name: "Project title" });
  await title.fill("Hinge");
  await (await workspaceLink(nav, "Library")).click();
  await leavePrompt(page).answer("Stay");
  await expect(title).toHaveValue("Hinge");
  await (await workspaceLink(nav, "Discover")).click();
  await leavePrompt(page).answer("Leave without saving");
  await expect(page).toHaveURL(discover);
  await expect(page.getByRole("heading", { name: "Discover", level: 1, exact: true })).toBeVisible();
  await expect(await workspaceLink(nav, "Discover")).toHaveAttribute("aria-current", "page");
  await page.getByRole("link", { name: "Help", exact: true }).click();
  await expect(page).toHaveURL("/help/projects/import");
  same();

  await page.goto(`${library}?from=bookmark`);
  await expect(page.getByRole("heading", { name: "Library", level: 1, exact: true })).toBeVisible();
  await expect(await workspaceLink(nav, "Library")).toHaveAttribute("aria-current", "page");

  await leaveDesignRunning(page, nav);
  const size = page.viewportSize();
  await expectNoCadOnPhone(page, library);
  if (size) await page.setViewportSize(size);

  await page.goto(settings);
  const sections = page.getByRole("navigation", { name: "Settings categories" });
  await expect(sections.getByRole("link")).toHaveText(["General", "Library", "Slicer", "Storage"]);
  await expect(sections.getByRole("link", { name: "Library" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Search providers" })).toBeVisible();
  await checkStorageHelp(page);

  const policy = page.getByRole("button", { name: "Revision policies", exact: true });
  await policy.click();
  const editor = page.getByRole("form", { name: "Revision policies" });
  await expect(editor.getByRole("combobox", { name: "Policy scope" })).toHaveValue("");
  const capture = editor.getByRole("combobox", { name: "Capture" });
  await expect(capture).toHaveValue("manual");
  await capture.selectOption("every");
  const saved = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/projects/revision-policies" && response.request().method() === "PUT",
  );
  await editor.getByRole("button", { name: "Save policy" }).click();
  expect((await saved).status()).toBe(200);
  await page.reload();
  await policy.click();
  await expect(capture).toHaveValue("every");
  expect((await page.request.get("/projects/assets/absent.js")).status()).toBe(404);
  await checkBrowserEngineSettings(page);
  await test.step("Library navigation and access checks stay beneath a Supervisor prefix", () => underPrefix(page));

  // Seeding this fixture deliberately visits two documents, outside the shell's same-page check.
  await openEarlierFromLibrary(page, browserName, info);
  await previewEarlierToolpath(page, info, false);
  await page.getByRole("button", { name: "Open…", exact: true }).click();
  await previewFromDevice(page, false);
  await previewDeviceFilaments(page, info);
  await page.getByRole("button", { name: "Open…", exact: true }).press("Enter");
  await previewDeviceSpeed(page, info);
  await test.step("the standalone Slicer admits only the plate within its selected build volume", () =>
    checkBuildVolume(page));
  await test.step("the standalone Slicer saves whole documents as exact Library revisions", () =>
    checkSlicerLibrarySave(page));
  await test.step("the standalone Slicer preserves conversion ancestry and credit", () => checkSlicerConversion(page));
  await test.step("the standalone Slicer waits for confirmation before saving a device file", () =>
    checkSlicerDeviceSave(page));
});

async function underPrefix(page: Page) {
  // #500 owns the production package. Supply the same trusted document metadata and
  // permission responses as an ingress host, but use the candidate's real release assets.
  const prefix = "/api/hassio_ingress/projects-fixture";
  const importPage = "/workspace/library/import";
  // Use the authenticated release document and assets. Login never publishes the app manifest.
  const supplied = await page.request.get(library, { maxRedirects: 0 });
  expect(supplied.ok()).toBe(true);
  const document = (await supplied.text())
    .replace('<html lang="en"', `<html lang="en" data-filament-host="home-assistant" data-ingress-path="${prefix}"`)
    .replaceAll("/projects/assets/", `${prefix}/projects/assets/`);
  let denied = false;
  const addresses: string[] = [];
  await page.route(`${prefix}/**`, async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(prefix.length);
    if (path.startsWith("/projects/assets/")) {
      await route.fulfill({ response: await route.fetch({ url: `${url.origin}${path}` }) });
    } else if (path === "/api/session/permissions") {
      await route.fulfill({ json: { role: "user", profile: "ingress-fixture", version: 1, printer_ids: null } });
    } else if (path === "/api/projects/library") {
      expect(route.request().headers()["x-filament-if-profile"]).toBe("ingress-fixture");
      await route.fulfill(denied ? { status: 401 } : { json: { projects: [], storage_configured: true } });
    } else if (path === "/api/projects/discover/settings") {
      await route.fulfill({ json: { providers: [], credentials_available: true, communities: [] } });
    } else if ([library, importPage, discover, cadPath, "/workspace/slicer"].includes(path)) {
      await route.fulfill({ contentType: "text/html; charset=utf-8", body: document });
    } else {
      await route.fulfill({ status: 404 });
    }
  });
  page.on("request", (request) => addresses.push(new URL(request.url()).pathname));
  await page.goto(`${prefix}${library}`);
  const empty = page.getByRole("heading", { name: "No saved projects yet" });
  await expect(empty).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main" });
  const next = nav.getByRole("link", { name: "Discover", exact: true });
  await expect
    .poll(() => destinations(nav))
    .toEqual([`${prefix}${library}`, `${prefix}${discover}`, `${prefix}${cadPath}`, `${prefix}/workspace/slicer`]);
  await next.click();
  await expect(page).toHaveURL(`${prefix}${discover}`);
  await expect(next).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("link", { name: "Open Library settings" })).toBeVisible();
  await page.goBack();
  await expect(empty).toBeVisible();
  await expect(page).toHaveURL(`${prefix}${library}`);

  const add = page.getByRole("link", { name: "Add to Library", exact: true });
  await expect(add).toHaveAttribute("href", `${prefix}${importPage}`);
  await add.click();
  await expect(page.getByRole("heading", { name: "Add to Library", exact: true })).toBeVisible();
  await expect(page).toHaveURL(`${prefix}${importPage}`);
  await page.goBack();
  await expect(empty).toBeVisible();
  await expect(page).toHaveURL(`${prefix}${library}`);
  const cad = await workspaceLink(nav, "CAD");
  await cad.click();
  await expect(page).toHaveURL(`${prefix}${cadPath}`);
  await expect(cad).toHaveAttribute("aria-current", "page");
  const kernel = await startBlankDesign(page);
  expect(kernel.startsWith(`${prefix}/projects/assets/apps/cad/`)).toBe(true);
  await page.goto(`${prefix}/workspace/slicer`);
  expect(await openStep(page)).toBe(kernel);
  await page.goto(`${prefix}${library}`);
  await expect(empty).toBeVisible();
  denied = true;
  await page.reload();
  await expect(page.getByRole("alert").getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await expect(page).toHaveURL(`${prefix}${library}`);
  expect(addresses).toContain(`${prefix}/api/projects/library`);
  expect(addresses.filter((path) => path.startsWith("/api/") && !path.startsWith(`${prefix}/`))).toEqual([]);
}
