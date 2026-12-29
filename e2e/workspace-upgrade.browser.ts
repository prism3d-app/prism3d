import { expect, type Page, test } from "@playwright/test";
import { enroll } from "./owner-passkey";
import { importClip, originalLink } from "./projects-owner-files";
import { required } from "./required";
import { expectLogin } from "./sign-in";
import {
  inspectLibraryOwner,
  readMarker,
  replaceWithCandidate,
  upgradeSandbox,
  writeLegacyMarker,
} from "./workspace-upgrade-sandbox";

const library = "/api/projects/library";
const fixtures = [
  { title: "Cabinet retainer", filename: "cable-clip.3mf" },
  { title: "Enclosure foot", filename: "bracket-mount.3mf" },
];

async function seedProject(page: Page, { title, filename }: (typeof fixtures)[number]) {
  const source = await importClip(page, filename, title);
  const link = await originalLink(page);
  return { title, link, bytes: source.buffer };
}

async function expectSavedProjects(page: Page, projects: Awaited<ReturnType<typeof seedProject>>[]) {
  const listing = await page.request.get(library, { maxRedirects: 0 });
  expect(listing.status()).toBe(200);
  const { projects: summaries }: { projects: { id: string; title: string }[] } = await listing.json();
  const identities = summaries.map(({ id, title }) => [id, title]).sort();
  expect(identities).toEqual(projects.map(({ title, link }) => [link.project, title]).sort());
  for (const { title, link, bytes } of projects) {
    const bookmark = `/workspace/library/projects/${link.project}`;
    await page.goto(bookmark);
    await expect(page).toHaveURL(bookmark);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    expect(await originalLink(page)).toEqual(link);
    const original = await page.request.get(link.href, { maxRedirects: 0 });
    expect(original.status()).toBe(200);
    expect(await original.body()).toEqual(bytes);
  }
}

test("replacing Projects with Workspace keeps existing Library identities, original bytes and storage markers", async ({
  page,
  baseURL,
}) => {
  const { project, baseURL: sandboxURL } = upgradeSandbox();
  expect(baseURL).toBe(sandboxURL);
  const published = required(process.env["PRISM3D_E2E_BASELINE_PROJECTS_IMAGE"], "the signed alpha image");
  const baseline = inspectLibraryOwner();
  expect(baseline.image).toBe(published);
  await expectLogin(page, "/workspace/library");
  await enroll(page, "Set up", "Ada", required(process.env["PRISM3D_E2E_UPGRADE_SETUP_CODE"], "the alpha setup code"));
  await expect(page).toHaveURL("/workspace/library");

  const projects = await test.step("Save two projects in the published alpha", async () => {
    const saved = [];
    for (const fixture of fixtures) saved.push(await seedProject(page, fixture));
    await expectSavedProjects(page, saved);
    return saved;
  });
  const managed = readMarker(baseline.id, "managed");
  expect(managed.length).toBe(36);
  // Alpha.2 initializes managed roots with .prism3d-storage. Plant a legacy
  // marker as separate pre-existing data; the alpha does not create it.
  const legacy = Buffer.from("5d133cf0-0194-4e97-8ff7-963547b3def9");
  writeLegacyMarker(baseline.id, legacy);
  expect(readMarker(baseline.id, "legacy")).toEqual(legacy);

  await page.goto("about:blank");
  const candidate = await test.step("Replace the Workshop on the same volumes", async () => {
    await replaceWithCandidate();
    const running = inspectLibraryOwner();
    expect(running.id).not.toBe(baseline.id);
    expect(readMarker(running.id, "managed")).toEqual(managed);
    expect(readMarker(running.id, "legacy")).toEqual(legacy);
    return running;
  });
  await test.step("Read the same identities and originals without importing anything", () =>
    expectSavedProjects(page, projects));
  expect(candidate.image).toBe(`ghcr.io/prism3d-app/prism3d-workspace:${project}`);
});
