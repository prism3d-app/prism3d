import { randomUUID } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import { strToU8, zipSync } from "fflate";
import { startBlankDesign } from "./cad-page";
import { clipFile, importClip, originalLink } from "./projects-owner-files";
import { workspaceLink } from "./shell-navigation";
import { expectClipWidth } from "./slicer-library";

const editorNames = ["CAD", "Slicer"] as const;
type Editor = (typeof editorNames)[number];
type Unavailable = 403 | 404;

const libraryApi = "/api/projects/library";
const viewport = { width: 1360, height: 960 };

/** Hosted browser runners install e2e dependencies only. Use a saved package, not the app's writer. */
function cadSample(name: string, value: string) {
  const design = {
    format: "prism3d.design",
    version: 1,
    units: "mm",
    parameters: [{ id: "p_wall", name: "wall", kind: "length", value, note: "" }],
    steps: [],
    bodies: [],
  };
  const buffer = Buffer.from(zipSync({ "design.json": strToU8(JSON.stringify(design)) }));
  return { name, mimeType: "application/zip", buffer };
}

function sample(editor: Editor, name: string, earlier: boolean) {
  return editor === "Slicer" ? clipFile(name, earlier ? 10 : 60) : cadSample(name, earlier ? "2 mm" : "8 mm");
}

function receipt(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("Projects did not return a save receipt");
  const file_id: unknown = "file_id" in value ? value.file_id : undefined;
  const revision_id: unknown = "revision_id" in value ? value.revision_id : undefined;
  if (typeof file_id !== "string" || typeof revision_id !== "string") {
    throw new Error("Projects did not return the saved file and revision IDs");
  }
  return { file: file_id, revision: revision_id };
}

async function publish(page: Page, project: string, editor: Editor, name: string, parent?: string) {
  const response = await page.request.post(`${libraryApi}/${encodeURIComponent(project)}/files`, {
    headers: { "X-Prism3D-Upload": "1" },
    multipart: {
      save_id: randomUUID(),
      ...(parent && { parent_revision_id: parent }),
      file: sample(editor, name, parent === undefined),
    },
  });
  expect(response.status()).toBe(201);
  return receipt(await response.json());
}

function address(url: URL) {
  url.searchParams.sort();
  return { origin: url.origin, pathname: url.pathname, query: [...url.searchParams] };
}

async function prepare(page: Page, editor: Editor) {
  await page.setViewportSize(viewport);
  await importClip(page, "source.3mf", `${editor} handoff fixture`);
  const project = decodeURIComponent((await originalLink(page)).project);
  const name = editor === "CAD" ? "Bracket.cad" : "Bracket.3mf";
  const older = await publish(page, project, editor, name);
  const newer = await publish(page, project, editor, name, older.revision);
  expect(newer.file).toBe(older.file);
  expect(newer.revision).not.toBe(older.revision);

  const detail = `/workspace/library/projects/${encodeURIComponent(project)}`;
  await page.goto(detail);
  await expect(page).toHaveURL(detail);
  const files = page.getByRole("region", { name: "Files", exact: true });
  const row = (number: number) => files.getByRole("group", { name: `${name}, revision ${number}`, exact: true });
  await expect(row(2)).toBeVisible();
  const link = row(1).getByRole("link", { name: new RegExp(`^Open in ${editor}\\b`) });
  await expect(link).toBeVisible();

  const path = `/workspace/${editor.toLowerCase()}`;
  const destination = `${path}?${new URLSearchParams({ project, ...older })}`;
  const anchor = `#revision-${encodeURIComponent(older.revision)}`;
  const original = `${libraryApi}/${encodeURIComponent(project)}/revisions/${encodeURIComponent(older.revision)}/original`;
  return { link, destination, detail, anchor, original };
}

const editingLease = /^\/api\/projects\/library\/[^/]+\/files\/[^/]+\/lock(?:\/[^/]+)?$/;
const scan = /^\/api\/projects\/library\/[^/]+\/external-changes\/scan$/;
const writeOwner = /^\/api\/(?:projects\/library|slicer\/jobs|production|printers)(?:\/|$)/;
const revisionBytes = /^\/api\/projects\/library\/[^/]+\/revisions\/[^/]+\/(?:original|download|mesh)$/;

function observesWrite(method: string, path: string) {
  // A Library visit can check its working directory on return; scanning does not accept changes.
  if (method === "POST" && scan.test(path)) return false;
  return method !== "GET" && method !== "HEAD" && writeOwner.test(path) && !editingLease.test(path);
}

function watchHandoff(page: Page) {
  const reads = new Set<string>();
  const writes: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    const method = request.method();
    if (method === "GET" && revisionBytes.test(pathname)) reads.add(pathname);
    if (observesWrite(method, pathname)) writes.push(`${method} ${pathname}`);
  });
  return (original: string) => {
    // Neither the newer original nor a rebuilt download may stand in for the selected one.
    expect([...reads]).toEqual([original]);
    expect(writes, "opening a revision does not save, queue, or print").toEqual([]);
  };
}

async function openRevision(
  page: Page,
  handoff: Awaited<ReturnType<typeof prepare>>,
  status: 200 | Unavailable,
  confirm?: () => Promise<void>,
) {
  const { link, destination, original } = handoff;
  const expected = address(new URL(destination, page.url()));
  const href = await link.getAttribute("href");
  if (!href) throw new Error("The revision action must have a bookmarkable editor address");
  expect(address(new URL(href, page.url()))).toEqual(expected);

  const [response] = await Promise.all([
    page.waitForResponse(
      (response) => response.request().method() === "GET" && new URL(response.url()).pathname === original,
    ),
    (async () => {
      await link.press("Enter");
      await confirm?.();
    })(),
  ]);
  expect(response.status()).toBe(status);
  await expect.poll(() => address(new URL(page.url()))).toEqual(expected);
}

async function opensEarlierAndReturns(page: Page, editor: Editor) {
  const handoff = await prepare(page, editor);
  const confirm = editor === "CAD" ? await keepDesignOpen(page, handoff.detail) : undefined;
  const checkTraffic = watchHandoff(page);
  await openRevision(page, handoff, 200, confirm);
  if (editor === "CAD") {
    await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
    const wall = page.getByRole("listitem").filter({ has: page.getByText("wall", { exact: true }) });
    await expect(wall.getByText("2 mm", { exact: true })).toBeVisible();
  } else {
    await expectClipWidth(page, 10);
  }

  await page.goBack();
  await expect(page).toHaveURL(handoff.detail + handoff.anchor);
  await expect(handoff.link).toBeFocused();
  checkTraffic(handoff.original);
}

async function keepDesignOpen(page: Page, detail: string) {
  const nav = page.getByRole("navigation", { name: "Main" });
  await (await workspaceLink(nav, "CAD")).click();
  await startBlankDesign(page);
  const workers = page.workers();
  expect(workers).toHaveLength(1);
  await page.goBack();
  await expect(page).toHaveURL(detail);
  return async () => {
    const close = page.getByRole("button", { name: "Close and open revision", exact: true });
    await expect(close).toBeVisible();
    expect(page.workers()).toEqual(workers);
    await close.click();
  };
}

async function leavesUnavailable(page: Page, editor: Editor, status: Unavailable) {
  const handoff = await prepare(page, editor);
  const checkTraffic = watchHandoff(page);
  // Leave the Library, the newer original, and the app packages real and accessible.
  await page.route(
    (url) => url.pathname === handoff.original,
    (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status, json: { code: status === 403 ? "forbidden" : "not_found" } })
        : route.fallback(),
  );
  await openRevision(page, handoff, status);
  const workspace = page.locator(editor === "CAD" ? "cad-page" : "slicer-page");
  const alert = workspace.getByRole("alert");
  await expect(alert).toBeVisible();
  await expect(alert).toHaveAttribute("data-error", editor === "CAD" ? "missing" : "library-access");
  if (editor === "Slicer") {
    await expect(workspace.getByRole("link", { name: "Back to Library" })).toHaveAttribute(
      "href",
      handoff.detail + handoff.anchor,
    );
  }
  await expect(workspace.getByRole("region", { name: /^(Design|Plates and parts)$/ })).toHaveCount(0);
  await expect(workspace.getByRole("link", { name: /^Download\b/ })).toHaveCount(0);
  await expect(workspace.getByRole("button", { name: /^(Save|Queue|Add to queue|Print|Start print)\b/ })).toHaveCount(
    0,
  );
  checkTraffic(handoff.original);
}

export const libraryEditorScenarios = editorNames.flatMap((editor) => [
  {
    title: `Library opens the older revision in ${editor} and Back focuses the invoking row link`,
    run: (page: Page) => opensEarlierAndReturns(page, editor),
  },
  ...([403, 404] as const).map((status) => ({
    title: `Library handoff to ${editor} reports an unavailable original (${status}) without falling back`,
    run: (page: Page) => leavesUnavailable(page, editor, status),
  })),
]);
