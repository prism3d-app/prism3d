import { expect, type Page } from "@playwright/test";
import { test } from "./owner-session";
import { required } from "./required";

const library = "/workspace/library";
const api = "/api/projects/library";
const start = `${api}/start`;
const grouped = `${api}/grouped`;
const listing = "https://models.example.test/bracket#variant-3";
const title = "Reference for a bench bracket";

function save(page: Page) {
  return page.getByRole("button", { name: "Save to Library", exact: true });
}

async function openIntake(page: Page) {
  await page.goto(library);
  await page.getByRole("link", { name: "Add to Library", exact: true }).click();
}

async function chooseFile(page: Page) {
  await page.getByLabel("Choose files", { exact: true }).setInputFiles({
    name: "bench-bracket.scad",
    mimeType: "text/plain",
    buffer: Buffer.from("cube([3, 5, 9]);\n"),
  });
  await expect(page.getByRole("form", { name: "Review import" })).toBeVisible();
  await expect(save(page)).toBeEnabled();
}

test("a title alone starts an idea with no files after cancelling an earlier draft", async ({ page }) => {
  await openIntake(page);
  const idea = page.getByRole("button", { name: "Write an idea" });
  await idea.click();
  await page.getByLabel("Project title").fill("Cancelled napkin sketch");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(idea).toBeFocused();
  await idea.click();
  const titleField = page.getByLabel("Project title");
  await expect(titleField).toHaveValue("");
  await titleField.fill("A foot for the bench");
  await save(page).click();
  await expect(page.getByRole("heading", { name: "A foot for the bench", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Add files", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Placement", exact: true }).click();
  await expect(page.locator('[data-placement-eligibility="no_saves"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose policy" })).toHaveCount(0);
  await page.getByRole("button", { name: "Back to project", exact: true }).click();
  await expect(page.getByRole("button", { name: "Move project", exact: true })).toBeVisible();
  const response = await page.request.get(api);
  expect(response.ok()).toBe(true);
  const { projects } = await response.json();
  expect(projects).toContainEqual(
    expect.objectContaining({
      title: "A foot for the bench",
      source_url: null,
      file_count: 0,
      revision_id: null,
    }),
  );
  expect(projects).not.toContainEqual(expect.objectContaining({ title: "Cancelled napkin sketch" }));
});

test("a link survives a lost create response, a cancelled review, and attaching files on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openIntake(page);
  const writes: string[] = [];
  await page.route(
    (url) => url.hostname === "models.example.test",
    () => {
      throw new Error("Saving a reference must not load the site");
    },
  );
  await page.route(`**${start}`, async (route) => {
    writes.push(required(route.request().postData() ?? undefined, "metadata start JSON"));
    if (writes.length !== 1) return route.fallback();
    const committed = await route.fetch();
    expect(committed.status()).toBe(201);
    await route.abort("failed");
  });
  await page.getByRole("button", { name: "Save a link only", exact: true }).click();
  await page.getByLabel("Project title").fill(title);
  await page.getByLabel("Web address").fill(listing);
  await page.getByLabel("Creator", { exact: true }).fill("Mira Chen");
  await page.getByLabel("License", { exact: true }).fill("CC BY 4.0");
  await save(page).click();
  const replay = page.waitForResponse((response) => response.url().endsWith(start) && response.status() === 200);
  await page.getByRole("button", { name: "Retry save", exact: true }).click();
  const { project_id: id } = await (await replay).json();
  expect(writes).toEqual([writes[0], writes[0]]);
  const address = `${library}/projects/${id}`;
  await expect(page).toHaveURL(address);
  const addFiles = page.getByRole("link", { name: "Add files", exact: true });
  await addFiles.click();
  await chooseFile(page);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page).toHaveURL(address);
  const before = await page.request.get(`${api}/${id}/files`);
  expect(await before.json()).toMatchObject({ files: [] });

  await addFiles.click();
  await chooseFile(page);
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
  const saved = page.waitForResponse((response) => response.url().endsWith(grouped) && response.status() === 201);
  await save(page).click();
  expect(await (await saved).json()).toMatchObject({ project_id: id });
  await expect(page).toHaveURL(address);
  await expect(page.getByRole("link", { name: "View on models.example.test" })).toHaveAttribute("href", listing);
  await expect(page.getByRole("link", { name: "Download bench-bracket.scad, revision 1" })).toBeVisible();
  const response = await page.request.get(api);
  expect(response.ok()).toBe(true);
  const { projects } = await response.json();
  expect(projects.filter((project: { title: string }) => project.title === title)).toEqual([
    expect.objectContaining({ id, source_url: listing, creator: "Mira Chen", license: "CC BY 4.0", file_count: 1 }),
  ]);
});
