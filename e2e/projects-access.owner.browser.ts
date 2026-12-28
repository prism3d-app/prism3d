import { buffer } from "node:stream/consumers";
import { expect, type Page } from "@playwright/test";
import { ownerRows, projects } from "./owner-database";
import { joinWorkshop } from "./owner-passkey";
import { ownerSandbox, test as ownerTest, restrictToOwner } from "./owner-session";
import { clipFile, download, importClip, type OriginalLink, originalLink } from "./projects-owner-files";

const test = ownerTest.extend<{ visitor: Page }>({
  async visitor({ browser }, use) {
    const page = await browser.newPage({ baseURL: ownerSandbox().baseURL, storageState: { cookies: [], origins: [] } });
    try {
      await restrictToOwner(page.context());
      await use(page);
    } finally {
      await page.close();
    }
  },
});

function revisionRequests(original: OriginalLink, file: ReturnType<typeof clipFile>, saveId: string) {
  const files = `/api/projects/library/${original.project}/files`;
  const options = {
    maxRedirects: 0,
    headers: { "X-Prism3D-Upload": "1" },
    multipart: { save_id: saveId, parent_revision_id: original.revision, file },
  };
  return {
    read: (page: Page) => page.request.get(original.href, { maxRedirects: 0 }),
    save: (page: Page) => page.request.post(files, options),
  };
}

async function saveRevision(page: Page, requests: ReturnType<typeof revisionRequests>) {
  const saved = await requests.save(page);
  expect(saved.status()).toBe(201);
  const receipt: unknown = await saved.json();
  if (
    !receipt ||
    typeof receipt !== "object" ||
    !("file_id" in receipt && typeof receipt.file_id === "string") ||
    !("revision_id" in receipt && typeof receipt.revision_id === "string")
  ) {
    throw new Error("Missing saved revision IDs");
  }
  return { file_id: receipt.file_id, revision_id: receipt.revision_id };
}

async function adminProfile(page: Page) {
  const permissions = await page.request.get("/api/session/permissions");
  expect(permissions.status()).toBe(200);
  const access: unknown = await permissions.json();
  expect(access).toMatchObject({ role: "admin" });
  if (!access || typeof access !== "object" || !("profile" in access) || typeof access.profile !== "string") {
    throw new Error("Missing Admin profile");
  }
  return access.profile;
}

function projectHistory() {
  // Neither Host admission nor a Storage receipt proves where Projects wrote this history.
  return ownerRows(
    projects,
    (uuid) => `select ${uuid("p.id")} as project, ${uuid("f.id")} as file,
      ${uuid("r.id")} as revision,
      case when r.parent_revision_id is not null then ${uuid("r.parent_revision_id")} end as parent,
      ${uuid("r.saved_by")} as saved_by, r.revision_number
      from projects p join project_files f on f.project_id = p.id
      join project_file_revisions r on r.file_id = f.id
      where p.title = 'Mothwing jig'
      order by r.revision_number`,
  );
}

test("a Member can find and branch an Admin's Library project without a project invite", async ({
  page: admin,
  visitor: member,
}) => {
  const title = "Mothwing jig";
  const first = await importClip(admin, "mothwing.3mf", title);
  const original = await originalLink(admin);
  const importer = await adminProfile(admin);
  const refit = clipFile("mothwing-refit.3mf");
  const second = await saveRevision(admin, revisionRequests(original, refit, "29891503-91ff-4d4b-ad9b-0623ebdb969f"));

  const { profile } = await joinWorkshop(admin, member, "Fable Fen", "/workspace/library");
  expect(profile).not.toBe(importer);
  await member.getByRole("link", { name: title, exact: true }).click();
  await expect(member).toHaveURL(`/workspace/library/projects/${original.project}`);
  const initial = await download(member, "Download original");
  expect(new URL(initial.url()).pathname).toBe(original.href);
  expect(await buffer(await initial.createReadStream())).toEqual(first.buffer);

  // Both edits start from revision 1, so the Member must create a sibling rather than extend the current tip.
  const branch = clipFile("mothwing-wide.3mf");
  const upload = revisionRequests(original, branch, "9ce54c73-bbaa-4190-9745-6656c41f5709");
  const third = await saveRevision(member, upload);
  expect(third.file_id).toBe(second.file_id);
  const replay = await upload.save(member);
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toEqual(third);

  await admin.reload();
  for (const [file, receipt, number] of [
    [refit, second, 2],
    [branch, third, 3],
  ] as const) {
    const saved = await download(admin, `Download ${file.name}, revision ${number}`);
    expect(new URL(saved.url()).pathname).toBe(
      `/api/projects/library/${original.project}/revisions/${receipt.revision_id}/original`,
    );
    expect(await buffer(await saved.createReadStream())).toEqual(file.buffer);
  }

  const common = { project: original.project.replaceAll("-", ""), file: second.file_id.replaceAll("-", "") };
  expect(projectHistory()).toEqual([
    {
      ...common,
      revision: original.revision.replaceAll("-", ""),
      parent: null,
      saved_by: importer.replaceAll("-", ""),
      revision_number: 1,
    },
    {
      ...common,
      revision: second.revision_id.replaceAll("-", ""),
      parent: original.revision.replaceAll("-", ""),
      saved_by: importer.replaceAll("-", ""),
      revision_number: 2,
    },
    {
      ...common,
      revision: third.revision_id.replaceAll("-", ""),
      parent: original.revision.replaceAll("-", ""),
      saved_by: profile.replaceAll("-", ""),
      revision_number: 3,
    },
  ]);
  console.log(`Verified Projects on ${process.env["PRISM3D_E2E_ENGINE"]}`);
});

test("a Guest in an open workshop cannot view a Library project or download or save its files", async ({
  page: admin,
  visitor: guest,
}) => {
  const title = "Marshbell gauge";
  await importClip(admin, "marshbell.3mf", title);
  const original = await originalLink(admin);
  const requests = revisionRequests(original, clipFile("marshbell-wide.3mf"), "5c75745d-c50f-48d2-9042-f843ea162939");
  const permissions = await guest.request.get("/api/session/permissions");
  expect(permissions.status()).toBe(200);
  expect(await permissions.json()).toMatchObject({ role: "guest" });
  const bookmark = `/workspace/library/projects/${original.project}`;
  await guest.goto(bookmark);
  expect(new URL(guest.url()).searchParams.get("next")).toBe(bookmark);
  await expect(guest.getByRole("heading", { name: "Sign in", exact: true })).toBeVisible();
  await expect(guest.getByRole("heading", { name: title, exact: true })).toHaveCount(0);
  await expect(guest.getByRole("link", { name: "Download original", exact: true })).toHaveCount(0);
  expect((await requests.read(guest)).status()).toBe(401);
  expect((await requests.save(guest)).status()).toBe(401);
});

test("Host suspension invalidates a Member's next Library download and revision save", async ({
  page: admin,
  visitor: member,
}) => {
  const first = await importClip(admin, "glimmerfin.3mf", "Glimmerfin spacer");
  const original = await originalLink(admin);
  const { profile, version } = await joinWorkshop(
    admin,
    member,
    "Pip Bracken",
    `/workspace/library/projects/${original.project}`,
  );
  const requests = revisionRequests(original, clipFile("glimmerfin-thick.3mf"), "19b1d971-c756-46cd-b871-c9ac8d80fac7");
  const read = await requests.read(member);
  expect(read.status()).toBe(200);
  expect(await read.body()).toEqual(first.buffer);
  await saveRevision(member, requests);
  await member.goto("about:blank");

  const suspended = await admin.request.put(`/api/people/${profile}/access`, { data: { role: "suspended", version } });
  expect(suspended.status()).toBe(204);
  const roster = await admin.request.get("/api/people");
  expect(roster.status()).toBe(200);
  expect(await roster.json()).toMatchObject({
    people: expect.arrayContaining([expect.objectContaining({ id: profile, suspended: true })]),
  });

  // Use the existing session and identical requests only after the Host has committed the suspension.
  expect((await requests.read(member)).status()).toBe(401);
  expect((await requests.save(member)).status()).toBe(401);
});

test("shared Storage settings remain Admin-only for a verified Member", async ({ page: admin, visitor: member }) => {
  const settings = "/api/projects/storage/settings";
  await joinWorkshop(admin, member, "Wren Tangle", "/workspace/library");
  expect((await admin.request.get(settings, { maxRedirects: 0 })).status()).toBe(200);
  expect((await member.request.get(settings, { maxRedirects: 0 })).status()).toBe(403);
});
