import { expect, type Page } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { ownerSandbox, restrictToOwner, test } from "./owner-session";

const library = "/workspace/library";
const title = "Workshop cart";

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
  const { project_id: id } = await receipt.json();
  const path = `${library}/projects/${id}`;
  await expect(page).toHaveURL(path);
  return { path, notes: `/api/projects/library/${id}/notes` };
}

test("the standalone host uses the session, not a supplied profile, to authorize notes", async ({
  page: admin,
  browser,
}) => {
  const { path, notes } = await createIdea(admin);
  const baseURL = ownerSandbox().baseURL;
  const member = await browser.newPage({ baseURL, storageState: { cookies: [], origins: [] } });
  try {
    await restrictToOwner(member.context());
    const { profile } = await joinWorkshop(admin, member, "Ari Example", path);
    const forged = { "X-Prism3D-Profile": profile };
    const { profile: adminProfile } = await (await admin.request.get("/api/session/permissions")).json();
    const saved = await member.request.post(notes, {
      headers: { "X-Prism3D-Profile": adminProfile },
      data: { text: "Leave room for the lower shelf." },
    });
    expect(saved.status()).toBe(201);
    const note = await saved.json();
    expect(note).toMatchObject({ visibility: "personal", is_author: true });

    const privateRead = await admin.request.get(notes, { headers: forged });
    expect(privateRead.status()).toBe(200);
    expect(await privateRead.json()).toEqual({ notes: [] });
    const notePath = `${notes}/${note.id}`;
    const data = { visibility: "workspace" };
    const refused = await admin.request.patch(notePath, { data, headers: forged });
    expect(refused.status()).toBe(404);
    expect(await refused.json()).toMatchObject({ code: "not_found" });
    expect((await member.request.patch(notePath, { data })).status()).toBe(200);
    expect(await (await admin.request.get(notes, { headers: forged })).json()).toEqual({
      notes: [{ ...note, visibility: "workspace", is_author: false }],
    });

    const guest = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    try {
      expect((await guest.request.get(notes, { headers: forged })).status()).toBe(401);
      expect((await guest.request.post(notes, { headers: forged, data: { text: "No session" } })).status()).toBe(401);
      expect((await guest.request.patch(notePath, { headers: forged, data })).status()).toBe(401);
    } finally {
      await guest.close();
    }
  } finally {
    await member.close();
  }
});
