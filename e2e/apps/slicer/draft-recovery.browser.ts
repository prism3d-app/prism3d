import { expect, type Page, test } from "@playwright/test";
import { userSession } from "../session";

const bracket = Buffer.from(`solid test
facet normal 0 0 1
outer loop
vertex 0 0 0
vertex 10 0 0
vertex 0 10 0
endloop
endfacet
endsolid test`);

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const resume = (page: Page) => page.getByRole("dialog", { name: "Resume your changes?" });

async function edit(page: Page, mode = "personal") {
  await userSession(page, "maker", mode);
  await page.goto("/workspace/slicer");
  await page.getByLabel("Device file").setInputFiles({ name: "Bracket.stl", mimeType: "model/stl", buffer: bracket });
  await button(page, "Plates & parts").click();
  await button(page, "Add plate").click();
  await expect(button(page, "Plate 02")).toBeVisible();
}

test("recovery survives reload, Not now, and closing the tab without uploading", async ({ page, context }) => {
  const writes: string[] = [];
  context.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/") && request.method() !== "GET") writes.push(request.url());
  });
  await edit(page);
  await expect(page.getByText("Draft kept in this browser")).toBeVisible();
  await page.reload();
  await expect(resume(page).getByText("Bracket.stl", { exact: true })).toBeVisible();
  await resume(page).getByRole("button", { name: "Not now" }).click();
  await expect(resume(page)).toHaveCount(0);
  await page.close();
  const next = await context.newPage();
  await userSession(next);
  await next.goto("/workspace/slicer");
  await resume(next).getByRole("button", { name: "Resume editing" }).click();
  await button(next, "Plates & parts").click();
  await expect(button(next, "Plate 02")).toBeVisible();
  await expect(next.getByText("Draft kept in this browser")).toBeVisible();
  await button(next, "Discard changes").click();
  await next.getByRole("dialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard changes" }).click();
  await expect(button(next, "Plate 02")).toHaveCount(0);
  await expect(next.getByText("Keeping draft in this browser…")).toHaveCount(0);
  await next.reload();
  await expect(button(next, "From this device")).toBeVisible();
  await expect(resume(next)).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("a shared tab cannot keep a private draft and can cancel leaving", async ({ page }) => {
  await edit(page, "shared");
  await expect(page.getByText("Changes are only in this tab")).toBeVisible();
  await button(page, "Open…").click();
  const leave = page.getByRole("dialog", { name: "Leave without keeping your changes?" });
  await expect(leave.getByRole("button", { name: "Keep editing" })).toBeFocused();
  await leave.getByRole("button", { name: "Keep editing" }).click();
  await expect(button(page, "Plate 02")).toBeVisible();
  await button(page, "Open…").click();
  await leave.getByRole("button", { name: "Leave without keeping" }).click();
  await expect(button(page, "From this device")).toBeVisible();
});

test("browser storage failure is visible and never closes the unsaved editor", async ({ page }) => {
  await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === "payloads") throw new DOMException("Storage is full", "QuotaExceededError");
      return put.call(this, value, key);
    };
  });
  await edit(page);
  await expect(page.getByText(/Not enough browser storage/)).toBeVisible();
  await expect(button(page, "Plate 02")).toBeVisible();
});

test("an expired draft is not offered after reload", async ({ page }) => {
  const editedAt = new Date();
  await page.clock.setFixedTime(editedAt);
  await edit(page);
  await expect(page.getByText("Draft kept in this browser")).toBeVisible();
  await page.clock.setFixedTime(editedAt.getTime() + 24 * 60 * 60 * 1000);
  await page.reload();
  await expect(button(page, "From this device")).toBeVisible();
  await expect(resume(page)).toHaveCount(0);
  await page.clock.setFixedTime(editedAt);
  await page.reload();
  await expect(resume(page)).toHaveCount(0);
});

async function libraryDraft(page: Page) {
  await userSession(page);
  const state = { changed: false, locked: false, denyPart: false };
  const requests: string[] = [];
  const writes: string[] = [];
  const acquisitions: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/") && request.method() !== "GET") {
      if (!/\/files\/[^/]+\/lock\/[^/]+$/.test(path)) writes.push(path);
      else if (request.method() === "PUT") acquisitions.push(path);
    }
  });
  await page.route("**/api/projects/library?*", (route) =>
    route.fulfill({ json: { projects: [{ id: "drafts", title: "Draft fixtures" }] } }),
  );
  await page.route("**/api/projects/library/drafts/files", (route) =>
    route.fulfill({
      json: {
        files: [
          {
            id: "base-file",
            revisions: [
              { id: "base-rev", file_name: "Base.stl" },
              ...(state.changed ? [{ id: "new-base", file_name: "Base.stl" }] : []),
            ],
          },
          {
            id: "part-file",
            revisions: [
              { id: "part-rev", file_name: "Added.stl" },
              { id: "new-part", file_name: "Added.stl" },
            ],
          },
        ],
      },
    }),
  );
  await page.route("**/files/*/lock/*", (route) =>
    route.fulfill({ status: state.locked && route.request().method() === "PUT" ? 409 : 200 }),
  );
  await page.route("**/files/*/lock", (route) =>
    route.fulfill({ json: { holder: state.locked ? { held_by: "other-editor" } : null } }),
  );
  await page.route("**/revisions/*/original", (route) => {
    const revision = new URL(route.request().url()).pathname.split("/").at(-2) ?? "";
    requests.push(revision);
    return state.denyPart && revision === "part-rev"
      ? route.fulfill({ status: 403 })
      : route.fulfill({ body: bracket });
  });
  await page.goto("/workspace/slicer?projects=stand-in");
  await button(page, "From Library").click();
  await button(page, "Draft fixtures").click();
  await button(page, "Base.stl Revision 1").click();
  await button(page, "Plates & parts").click();
  await button(page, "Add plate").click();
  await button(page, "Add part").click();
  await page.getByRole("dialog", { name: "Add part" }).getByRole("button", { name: "From Library" }).click();
  const chooser = page.locator("projects-choose-file");
  await chooser.getByRole("button", { name: "Draft fixtures", exact: true }).click();
  await chooser.getByRole("button", { name: "Added.stl Revision 1", exact: true }).click();
  await expect(
    page.getByRole("list", { name: "Parts on plate 02" }).getByText("Added.stl", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Draft kept in this browser")).toBeVisible();
  expect(requests.splice(0)).toEqual(["base-rev", "part-rev"]);
  expect(acquisitions.splice(0)).toHaveLength(1);
  return { state, requests, writes, acquisitions };
}

test("Library recovery re-reads the exact added revision and leaves a locked draft unapplied", async ({ page }) => {
  const { writes, requests, state, acquisitions } = await libraryDraft(page);
  await page.reload();
  await resume(page).getByRole("button", { name: "Resume editing" }).click();
  await button(page, "Plates & parts").click();
  await button(page, "Plate 02").click();
  await expect(
    page.getByRole("list", { name: "Parts on plate 02" }).getByText("Added.stl", { exact: true }),
  ).toBeVisible();
  expect(requests.splice(0)).toEqual(["base-rev", "part-rev"]);
  expect(acquisitions).toEqual([]);
  await expect(button(page, "Add plate")).toBeDisabled();
  await button(page, "Start editing").click();
  await expect(button(page, "Add plate")).toBeEnabled();
  expect(acquisitions.splice(0)).toHaveLength(1);

  state.locked = true;
  await page.reload();
  await resume(page).getByRole("button", { name: "Resume editing" }).click();
  await expect(page.getByText(/Read only · Someone else is editing/)).toBeVisible();
  await expect(page.getByText(/Your draft was kept in this browser/)).toBeVisible();
  await button(page, "Plates & parts").click();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  await expect(button(page, "Add plate")).toBeDisabled();
  expect(writes).toEqual([]);
  expect(acquisitions).toEqual([]);
});

test("changed Library base and revoked added-part access do not discard or apply the draft", async ({ page }) => {
  const { writes, requests, state } = await libraryDraft(page);
  state.changed = true;
  await page.reload();
  await resume(page).getByRole("button", { name: "Resume editing" }).click();
  await expect(page.getByText(/A newer Library revision exists/)).toBeVisible();
  expect(requests).toEqual([]);

  state.changed = false;
  state.denyPart = true;
  await page.reload();
  await resume(page).getByRole("button", { name: "Resume editing" }).click();
  await expect(page.getByText(/Couldn’t reopen every source/)).toBeVisible();
  await expect(button(page, "Plate 02")).toHaveCount(0);
  expect(requests.splice(0)).toEqual(["base-rev", "part-rev"]);
  expect(writes).toEqual([]);
});

test("canceling recovery while a Library original is still loading leaves the draft available", async ({ page }) => {
  const { writes } = await libraryDraft(page);
  const waiting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  await page.route("**/revisions/base-rev/original", async (route) => {
    waiting.resolve();
    await finish.promise;
    await route.fulfill({ body: bracket }).catch(() => {});
  });
  try {
    await page.reload();
    await resume(page).getByRole("button", { name: "Resume editing" }).click();
    await waiting.promise;
    await page.getByRole("dialog", { name: "Opening draft…" }).getByRole("button", { name: "Cancel" }).click();
  } finally {
    finish.resolve();
  }
  await expect(button(page, "From this device")).toBeVisible();
  await expect(button(page, "Plate 01")).toHaveCount(0);
  await page.unroute("**/revisions/base-rev/original");
  await page.reload();
  await resume(page).getByRole("button", { name: "Resume editing" }).click();
  await button(page, "Plates & parts").click();
  await expect(button(page, "Plate 02")).toBeVisible();
  expect(writes).toEqual([]);
});
