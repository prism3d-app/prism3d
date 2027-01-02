import { expect, type Page, test } from "@playwright/test";
import { checkGrantReview, checkRevokedEditor } from "./composed-grants";
import { composedState } from "./composed-setup.config";
import { libraryEditorScenarios } from "./library-editor-handoff";
import { restartWorkshopOwner } from "./owner-database";
import { joinWorkshop, suspendUser } from "./owner-passkey";
import { replaceSource, withDryer } from "./place-sensors";
import { expectPrintQueue } from "./production-placeholder";
import { clipFile, importClip, originalLink } from "./projects-owner-files";
import { expectDefaultLocalLibrary, expectPrivateSlicer } from "./projects-release-storage";
import { addDiscoverCommunity, openDiscoverSettings } from "./projects-settings";
import { releaseManifest } from "./release-document";
import { required } from "./required";
import { destinations, expandGroup, workspaceButton } from "./shell-navigation";
import { signIn } from "./sign-in";
import { checkSliceTarget } from "./slice-target";
import { checkBrowserEngines } from "./slicer-browser-engines";
import { checkBuildVolume } from "./slicer-build-volume";
import { openEarlierFromLibrary } from "./slicer-library";
import { checkSlicerConversion, checkSlicerDeviceSave, checkSlicerLibrarySave } from "./slicer-library-save";
import { checkPartHistory, checkPlateHistory } from "./slicer-page";
import { checkPinnedRecovery } from "./slicer-pinned-recovery";
import { checkMissingNozzle, checkProfileDefaults } from "./slicer-profile-defaults";
import { checkBrowserEngineSettings } from "./slicer-settings";
import { previewDeviceSpeed } from "./slicer-speed";
import { previewDeviceFilaments, previewEarlierToolpath, previewFromDevice } from "./slicer-toolpath";
import { remainingWeight } from "./spool-reading";
import { checkPrivatePrintUploads } from "./workshop-print-uploads";
import { expectLiveSlotSpool, openSlotDetails, slotPrinter } from "./workshop-spool";

const admitted = test.extend<{ visitor: Page }>({
  async storageState({ baseURL }, use) {
    if (baseURL !== `http://localhost:${process.env["PRISM3D_E2E_PORT"]}`) {
      throw new Error("The composed session belongs to its disposable Workshop sandbox.");
    }
    await use(JSON.parse(required(process.env[composedState], "the composed sandbox session")));
  },
  async visitor({ browser, baseURL }, use) {
    const page = await browser.newPage({
      baseURL: required(baseURL, "the Workshop URL"),
      storageState: { cookies: [], origins: [] },
    });
    try {
      await use(page);
    } finally {
      await page.close();
    }
  },
});

test("one Host sign-in returns to a Library import bookmark and opens the installed Workshop apps", async ({
  page,
}) => {
  const bookmark = "/workspace/library/import?source=listing";
  await expectPrivateSlicer(page);
  await page.goto(bookmark);
  expect(new URL(page.url()).searchParams.get("next")).toBe(bookmark);
  await page.getByRole("link", { name: "Continue with Sandbox" }).click();
  await expect(page).toHaveURL(bookmark);
  await expect(page.getByRole("heading", { name: "Import 3MF" })).toBeVisible();
  expect((await releaseManifest(page)).apps.map(({ id }) => id)).toEqual([
    "printers",
    "filament",
    "projects",
    "cad",
    "slicer",
    "production",
    "automations",
    "help",
    "settings",
  ]);

  const sidebar = page.getByRole("complementary");
  const nav = sidebar.getByRole("navigation", { name: "Main" });
  await expect(workspaceButton(nav)).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => destinations(nav))
    .toEqual(["/workspace/library", "/workspace/discover", "/workspace/cad", "/workspace/slicer"]);

  for (const [label, path, heading, group] of [
    ["All printers", "/", "Printers", "Printers"],
    ["My spools", "/filament/spools", "My spools", "Filament"],
    ["Library", "/workspace/library", "Library", "Workspace"],
    ["Discover", "/workspace/discover", "Discover", "Workspace"],
    ["CAD", "/workspace/cad", "CAD", "Workspace"],
    ["Slicer", "/workspace/slicer", "Slicer", "Workspace"],
    ["Print queue", "/printers/queue", "Print queue", "Printers"],
    ["Help", "/help", "Help", null],
    ["Automations", "/automations", "Automations", null],
    ["Settings", "/settings", "Settings", null],
  ] as const) {
    if (group) await expandGroup(nav, group);
    const link = sidebar.getByRole("link", { name: label, exact: true });
    await link.click();
    await expect(page).toHaveURL(path);
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("main").getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }
});

admitted("Workshop Help can link a User to Settings without exposing Capture", async ({ page: admin, visitor }) => {
  const probes: string[] = [];
  visitor.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/settings/capture")) probes.push(path);
  });
  await joinWorkshop(admin, visitor, "Robin", "/help/settings/capture");
  await expect(visitor.getByRole("article")).toBeVisible();
  const open = visitor.getByRole("link", { name: "Open Settings →" });
  await expect(open).toHaveAttribute("href", "/settings#capture");
  await open.press("Enter");
  await expect(visitor).toHaveURL("/settings#capture");
  const categories = visitor.getByRole("navigation", { name: "Settings categories" });
  await expect(categories.getByRole("link", { name: "General" })).toHaveAttribute("aria-current", "page");
  await expect(categories.getByRole("link", { name: "Capture" })).toHaveCount(0);
  await expect(visitor.locator("settings-capture")).toHaveCount(0);
  expect(probes).toEqual([]);
});

admitted("one failed Help publication leaves the other installed groups readable", async ({ page }) => {
  await page.route("**/filament/assets/apps/filament/help/index.json", (route) => route.fulfill({ status: 503 }), {
    times: 1,
  });
  await page.goto("/help");
  const main = page.getByRole("main");
  const filament = main.getByRole("region", { name: "Filament" });
  await expect(filament.getByRole("alert")).toBeVisible();
  for (const name of ["General", "Printers", "Library", "Slicer", "Print queue", "Automations", "Settings"]) {
    await expect(main.getByRole("region", { name }).getByRole("listitem").first()).toBeVisible();
  }
  await filament.getByRole("button", { name: "Try again" }).click();
  await expect(filament.getByRole("listitem").first()).toBeVisible();
  await expect(main.getByRole("alert")).toHaveCount(0);
});

admitted("a visible Machines target is usable for slicing without printer control", async ({ page, visitor }) => {
  await checkSliceTarget(page, visitor);
});

admitted("stock Workshop keeps offline print settings through editable 3MF reopen and reset", ({ page }) =>
  checkProfileDefaults(page),
);

admitted("stock Workshop withholds offline print settings until a nozzle is chosen", ({ page }) =>
  checkMissingNozzle(page),
);

admitted("Workshop loads only explicitly selected browser engines from the installed Slicer", ({ page }) =>
  checkBrowserEngines(page),
);

admitted("Workshop restores pinned browser engines and independent edits from an editable Library 3MF", ({ page }) =>
  checkPinnedRecovery(page),
);

admitted("the installed Slicer submits only the plate within its selected build volume", ({ page }) =>
  checkBuildVolume(page),
);

admitted("the installed Slicer saves whole documents as exact Library revisions", ({ page }) =>
  checkSlicerLibrarySave(page),
);

admitted("the installed Slicer saves a derived 3MF with its original Library credit", ({ page }) =>
  checkSlicerConversion(page),
);

admitted("the installed Slicer saves a device file only after confirming the project", ({ page }) =>
  checkSlicerDeviceSave(page),
);

admitted(
  "the installed Slicer opens the chosen Library revision, even after a newer save",
  async ({ page, browserName, visitor }, info) => {
    const unauthenticated = await visitor.request.get("/api/projects/library?extension=3mf,step", { maxRedirects: 0 });
    expect(unauthenticated.status()).toBe(401);
    await openEarlierFromLibrary(page, browserName, info, "small");
    await page.getByRole("button", { name: "Plates & parts" }).press("Enter");
    await checkPlateHistory(page);
    await checkPartHistory(page);
  },
);

admitted("the installed Slicer draws the chosen saved G-code, never the newer revision", async ({ page }, info) => {
  await previewEarlierToolpath(page, info, true);
  await page.getByRole("button", { name: "Open…", exact: true }).click();
  await page.setViewportSize({ width: 768, height: 1024 });
  await previewFromDevice(page, true);
  await page.setViewportSize({ width: 1024, height: 720 });
  await previewDeviceFilaments(page, info);
  await page.getByRole("button", { name: "Open…", exact: true }).press("Enter");
  await previewDeviceSpeed(page, info);
});

admitted(
  "Print queue opens a private upload that can be kept or recovered without exposing its bookmark to another profile",
  async ({ page: admin, visitor }, info) => {
    await checkPrivatePrintUploads(admin, visitor, info);
  },
);

admitted.describe("Library editor handoff", () => {
  for (const { title, run } of libraryEditorScenarios) admitted(title, ({ page }) => run(page));
});

admitted(
  "Printers receives a live Filament weight update and reopens the same spool after restart",
  async ({ page, visitor }) => {
    const { printer, code, path } = await expectLiveSlotSpool(page);
    await page.goto("about:blank");
    await restartWorkshopOwner("prism3d");
    // A new browser cannot satisfy these checks with the original page's cached slot or session.
    await signIn(visitor);
    const printers = await visitor.request.get("/api/printers");
    expect(printers.status()).toBe(200);
    expect(await printers.json()).toContainEqual(expect.objectContaining({ id: printer, name: slotPrinter }));
    const slot = await openSlotDetails(visitor);
    await expect(remainingWeight(slot)).toHaveAttribute("value", "642.5");
    const link = slot.getByRole("link", { name: "Open spool →", exact: true });
    await expect(link).toHaveAttribute("href", path);
    const placement = await visitor.request.get("/api/filament/printer-slot", {
      params: { printer, holder: "external:1" },
    });
    expect(placement.status()).toBe(200);
    expect(await placement.json()).toMatchObject({ placed: { code } });
    await link.click();
    await expect(visitor).toHaveURL(path);
    const spool = await visitor.request.get(`/api${path}`);
    expect(spool.status()).toBe(200);
    expect(await spool.json()).toMatchObject({ remaining_grams: 642.5 });
  },
);

admitted("Host source settings link a real Filament dryer and reject a stale source", async ({ page }) => {
  await withDryer(page, "bundled", (binding) => replaceSource(page, binding));
});

admitted("Projects Discover opens its real contribution in Workshop Settings", async ({ page }) => {
  await page.goto("/workspace/discover");
  await openDiscoverSettings(page);
  await expect(page.getByRole("region", { name: "Storage locations" })).toBeVisible();
  await expectDefaultLocalLibrary(page);
});

async function readSettings(page: Page, path: string): Promise<unknown> {
  const response = await page.request.get(path, { maxRedirects: 0 });
  expect(response.status(), path).toBe(200);
  return response.json();
}

admitted(
  "a User can save a personal fleet view but cannot invite another person",
  async ({ page: admin, visitor: user }) => {
    await admin.goto("/settings");
    await expect(admin.getByRole("button", { name: "Create invite code" })).toBeVisible();
    await expect(admin.getByRole("region", { name: "Sign-in", exact: true }).getByRole("switch")).toHaveCount(0);
    const { profile } = await joinWorkshop(admin, user, "Morgan", "/settings");
    await expect(user.getByRole("heading", { name: "Release updates" })).toBeVisible();
    await expect(user.getByRole("region", { name: "Sign-in", exact: true })).toHaveCount(0);
    await expect(user.getByRole("region", { name: "Your sign-in", exact: true })).toBeVisible();
    await expect(user.getByRole("button", { name: "Create invite code" })).toHaveCount(0);
    expect((await user.request.post("/api/people/invites")).status()).toBe(403);
    expect((await user.request.get("/api/printers/recording-policy")).status()).toBe(403);

    for (const page of [admin, user]) {
      const categories = page.getByRole("navigation", { name: "Settings categories" });
      await categories.getByRole("link", { name: "Printers" }).click();
      await expect(page.getByRole("button", { name: "Default view: Cards" })).toBeVisible();
    }
    await expect(admin.getByRole("region", { name: "Print history" })).toBeVisible();
    await expect(user.getByRole("region", { name: "Print history" })).toHaveCount(0);
    await user.getByRole("button", { name: "Default view: Cards" }).click();
    await user.getByRole("dialog", { name: "Default view" }).getByRole("button", { name: "Compact" }).click();
    const saved = user.getByRole("button", { name: "Default view: Compact" });
    await expect(saved).toBeVisible();
    await user.reload();
    await expect(saved).toBeVisible();
    const path = "/api/printers/display-preference";
    expect(await readSettings(user, path)).toEqual({ default_view: "compact", profile_scope: profile });
    expect(await readSettings(admin, path)).toMatchObject({ default_view: "cards" });
    await checkBrowserEngineSettings(user);
  },
);

admitted(
  "two Admins review competing changes and reconcile a lost grant reply",
  async ({ page, visitor, browser, baseURL }) => {
    const user = await browser.newPage({
      baseURL: required(baseURL, "the Workshop URL"),
      storageState: { cookies: [], origins: [] },
    });
    try {
      await checkGrantReview(page, visitor, user);
    } finally {
      await user.close();
    }
  },
);

admitted("a pending grant cannot outlive the editing Admin’s authority", async ({ page, visitor }) => {
  await checkRevokedEditor(page, visitor);
});

admitted(
  "Library Settings restores a User's private community after Projects restarts without granting Storage administration",
  async ({ page: admin, visitor: user }) => {
    await joinWorkshop(admin, user, "Ari", "/settings?category=projects");
    await expect(user.getByRole("heading", { name: "Discover communities" })).toBeVisible();
    await expect(user.getByRole("region", { name: "Storage locations" })).toHaveCount(0);
    expect((await user.request.get("/api/projects/storage/settings")).status()).toBe(403);
    const community = { name: "Model club", domain: "models.example", custom: true };
    const remove = await addDiscoverCommunity(user, community.name, community.domain);
    await user.goto("about:blank");
    await restartWorkshopOwner("projects");
    await user.goto("/workspace/discover");
    await openDiscoverSettings(user);
    await expect(remove).toBeVisible();
    const path = "/api/projects/discover/settings";
    expect(await readSettings(user, path)).toMatchObject({ communities: expect.arrayContaining([community]) });
    expect(await readSettings(admin, path)).toMatchObject({
      communities: expect.not.arrayContaining([expect.objectContaining({ domain: community.domain })]),
    });
  },
);

admitted(
  "a Library project bookmark survives joining and reload, and its downloads and saves require a current profile",
  async ({ page: admin, visitor }) => {
    const title = "Copperpetal clamp";
    const source = await importClip(admin, "copperpetal.3mf", title);
    const { href, project, revision } = await originalLink(admin);
    const detail = `/workspace/library/projects/${project}`;
    await expect(admin).toHaveURL(detail);
    const read = () => visitor.request.get(href, { maxRedirects: 0 });
    const upload = {
      maxRedirects: 0,
      headers: { "X-Prism3D-Upload": "1" },
      multipart: {
        save_id: "023880e2-487d-417f-b0d7-99ff049e8258",
        parent_revision_id: revision,
        file: clipFile("copperpetal-wide.3mf"),
      },
    };
    const save = () => visitor.request.post(`/api/projects/library/${project}/files`, upload);
    expect((await read()).status()).toBe(401);
    expect((await save()).status()).toBe(401);

    // This invites the person to the Workshop, not to this project.
    const bookmark = `${detail}?from=bookmark`;
    const { profile, version } = await joinWorkshop(admin, visitor, "Aster Mallow", `${bookmark}#revision-${revision}`);
    const heading = visitor.getByRole("heading", { name: title, exact: true });
    await expect(heading).toBeVisible();
    await visitor.reload();
    await expect(heading).toBeVisible();
    await expect(visitor.getByRole("group", { name: "copperpetal.3mf, revision 1", exact: true })).toBeVisible();
    await expect(visitor).toHaveURL(bookmark);
    const original = await read();
    expect(original.status()).toBe(200);
    expect(await original.body()).toEqual(source.buffer);
    expect((await save()).status()).toBe(201);
    await visitor.goto("about:blank");

    await suspendUser(admin, profile, version);
    // These are new calls through the same browser session, not requests already in flight.
    expect((await read()).status()).toBe(401);
    expect((await save()).status()).toBe(401);
  },
);

const queue = "/api/production/queue";

async function expectEmptyQueue(page: Page) {
  const response = await page.request.get(queue, { maxRedirects: 0 });
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("private, no-store");
  expect(await response.json()).toEqual([]);
}

admitted(
  "the Print queue placeholder ships with a read-only API that follows current Workshop access",
  async ({ page: admin, visitor }) => {
    const headers = { "X-Prism3D-Role": "admin" };
    expect((await visitor.request.get(queue, { headers, maxRedirects: 0 })).status()).toBe(401);
    await expectEmptyQueue(admin);
    expect((await admin.request.post(queue)).status()).toBe(405);

    const { profile, version } = await joinWorkshop(admin, visitor, "Robin", "/printers/queue");
    await expectPrintQueue(visitor);
    await expectEmptyQueue(visitor);
    await suspendUser(admin, profile, version);
    expect((await visitor.request.get(queue, { headers, maxRedirects: 0 })).status()).toBe(401);
    await expectEmptyQueue(admin);
  },
);
