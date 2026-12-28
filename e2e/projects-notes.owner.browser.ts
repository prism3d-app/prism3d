import { expect, type Page } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { ownerSandbox, test as ownerTest, restrictToOwner } from "./owner-session";

const library = "/workspace/library";
const title = "Workshop cart";
const shareNote = "Show this note to workspace";
const unshareNote = "Make this note personal";
const notesRefreshMs = 5_000;

const test = ownerTest.extend<{ user: Page }>({
  async user({ browser }, use) {
    const page = await browser.newPage({ baseURL: ownerSandbox().baseURL, storageState: { cookies: [], origins: [] } });
    try {
      await restrictToOwner(page.context());
      await use(page);
    } finally {
      await page.close();
    }
  },
});

async function createIdea(page: Page) {
  await page.goto(library);
  await page.getByRole("link", { name: "Add to Library", exact: true }).click();
  await page.getByRole("button", { name: "Write an idea", exact: true }).click();
  await page.getByLabel("Project title", { exact: true }).fill(title);
  const saved = page.waitForResponse(
    (reply) => reply.request().method() === "POST" && new URL(reply.url()).pathname === "/api/projects/library/start",
  );
  await page.getByRole("button", { name: "Save to Library", exact: true }).click();
  const receipt = await saved;
  expect(receipt.status()).toBe(201);
  const result: unknown = await receipt.json();
  if (!result || typeof result !== "object" || !("project_id" in result) || typeof result.project_id !== "string") {
    throw new Error("Missing saved project ID");
  }
  const path = `${library}/projects/${result.project_id}`;
  await expect(page).toHaveURL(path);
  return { path, notes: `/api/projects/library/${result.project_id}/notes` };
}

test("the standalone host uses the session, not a supplied profile, to authorize notes", async ({
  page: admin,
  user,
  browser,
}) => {
  const { path, notes } = await createIdea(admin);
  const { profile } = await joinWorkshop(admin, user, "Ari Example", path);
  const forged = { "X-Prism3D-Profile": profile };
  const permissions = await admin.request.get("/api/session/permissions");
  expect(permissions.status()).toBe(200);
  const access: unknown = await permissions.json();
  const saved = await user.request.post(notes, {
    headers: { "X-Prism3D-Profile": stringField(access, "profile") },
    data: { text: "Leave room for the lower shelf." },
  });
  expect(saved.status()).toBe(201);
  const note: unknown = await saved.json();
  expect(note).toMatchObject({ visibility: "personal", is_author: true });
  const id = stringField(note, "id");

  const privateRead = await admin.request.get(notes, { headers: forged });
  expect(privateRead.status()).toBe(200);
  expect(await privateRead.json()).toEqual({ notes: [] });
  const notePath = `${notes}/${id}`;
  const data = { visibility: "workspace" };
  const refused = await admin.request.patch(notePath, { data, headers: forged });
  expect(refused.status()).toBe(404);
  expect(await refused.json()).toMatchObject({ code: "not_found" });
  expect((await user.request.patch(notePath, { data })).status()).toBe(200);
  expect(await (await admin.request.get(notes, { headers: forged })).json()).toEqual({
    notes: [
      {
        id,
        text: "Leave room for the lower shelf.",
        created_at: stringField(note, "created_at"),
        visibility: "workspace",
        is_author: false,
      },
    ],
  });

  const signedOut = await browser.newContext({
    baseURL: ownerSandbox().baseURL,
    storageState: { cookies: [], origins: [] },
  });
  try {
    expect((await signedOut.request.get(notes, { headers: forged })).status()).toBe(401);
    expect((await signedOut.request.post(notes, { headers: forged, data: { text: "No session" } })).status()).toBe(401);
    expect((await signedOut.request.patch(notePath, { headers: forged, data })).status()).toBe(401);
  } finally {
    await signedOut.close();
  }
});

function stringField(value: unknown, name: string): string {
  if (value && typeof value === "object") {
    const field: unknown = Reflect.get(value, name);
    if (typeof field === "string") return field;
  }
  throw new Error(`Missing ${name} in fixture response`);
}

function notesHeading(page: Page) {
  return page.getByRole("heading", { name: "Notes", exact: true });
}

function noteRows(page: Page) {
  return page.getByRole("region", { name: "Notes", exact: true }).getByRole("listitem");
}

function noteRow(page: Page, text: string) {
  return noteRows(page).filter({ has: page.getByText(text, { exact: true }) });
}

async function openNotes(page: Page, path: string) {
  await page.getByRole("button", { name: "Notes", exact: true }).click();
  await expect(notesHeading(page)).toBeVisible();
  await expect(page).toHaveURL(path);
}

async function expectEmptyNotesOnOpen(page: Page, path: string, notes: string) {
  // Wait for the real read before checking absence, so a blank loading view cannot pass.
  const [loaded] = await Promise.all([
    page.waitForResponse((reply) => reply.request().method() === "GET" && new URL(reply.url()).pathname === notes),
    openNotes(page, path),
  ]);
  expect(loaded.status()).toBe(200);
  expect(await loaded.json()).toEqual({ notes: [] });
  await expect(page.getByRole("region", { name: "Notes", exact: true })).toHaveAttribute("data-state", "empty");
  await expect(noteRows(page)).toHaveCount(0);
}

async function addNote(page: Page, text: string) {
  await page.getByRole("button", { name: "Add note", exact: true }).click();
  await page.getByLabel("Note", { exact: true }).fill(text);
  await page.getByRole("button", { name: "Save note", exact: true }).click();
  await expect(noteRow(page, text)).toHaveAttribute("data-visibility", "personal");
}

test("only the selected workspace note appears in a reader's open Notes, never on the project summary", async ({
  page: reader,
  user: author,
}) => {
  const personalText = "Measure the wheel clearance before drilling.";
  const sharedText = "Use the 18 mm plywood for the lower shelf.";
  await reader.clock.install();
  const { path, notes } = await createIdea(reader);

  await author.setViewportSize({ width: 390, height: 844 });
  await joinWorkshop(reader, author, "Finch Example", path);
  await openNotes(author, path);
  await author.getByRole("button", { name: "Add note", exact: true }).click();
  const field = author.getByLabel("Note", { exact: true });
  await field.fill("This draft should not be saved.");
  await author.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(field).toHaveCount(0);
  await addNote(author, personalText);
  await addNote(author, sharedText);
  await expect(noteRows(author)).toHaveCount(2);
  expect(await author.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await expectEmptyNotesOnOpen(reader, path, notes);
  const selected = noteRow(author, sharedText);
  await selected.getByRole("button", { name: shareNote, exact: true }).click();
  await expect(selected).toHaveAttribute("data-visibility", "workspace");
  await expect(noteRow(author, personalText)).toHaveAttribute("data-visibility", "personal");

  // The reader stays in Notes while both visibility changes arrive from the real service.
  await reader.clock.fastForward(notesRefreshMs);
  const workspaceNote = noteRow(reader, sharedText);
  await expect(workspaceNote.getByText(sharedText, { exact: true })).toBeVisible();
  await expect(workspaceNote).toHaveAttribute("data-visibility", "workspace");
  await expect(noteRows(reader)).toHaveCount(1);
  await expect(reader.getByText(personalText, { exact: true })).toHaveCount(0);
  for (const action of [shareNote, unshareNote]) {
    await expect(reader.getByRole("button", { name: action, exact: true })).toHaveCount(0);
  }

  await author.getByRole("button", { name: "Project", exact: true }).click();
  await expect(author.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await expect(author.getByText(personalText, { exact: true })).toHaveCount(0);
  await expect(author.getByText(sharedText, { exact: true })).toHaveCount(0);
  await openNotes(author, path);
  await selected.getByRole("button", { name: unshareNote, exact: true }).click();
  await expect(selected).toHaveAttribute("data-visibility", "personal");

  await reader.clock.fastForward(notesRefreshMs);
  await expect(noteRows(reader)).toHaveCount(0);
  await expect(reader.getByText(sharedText, { exact: true })).toHaveCount(0);
  await expect(notesHeading(reader)).toBeVisible();

  await author.getByRole("button", { name: "Menu", exact: true }).click();
  await author.getByRole("button", { name: "Sign out", exact: true }).click();
  await expect(author).toHaveURL("/login?stay=1");
  expect((await author.request.get(notes)).status()).toBe(401);
  await expect(author.getByText(personalText, { exact: true })).toHaveCount(0);
  await expect(author.getByText(sharedText, { exact: true })).toHaveCount(0);
});
