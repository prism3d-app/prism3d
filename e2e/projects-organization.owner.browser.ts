import { expect, type Page } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { ownerSandbox, test as ownerTest, restrictToOwner } from "./owner-session";

const library = "/workspace/library";
const title = "Workbench tray";

const test = ownerTest.extend<{ member: Page }>({
  async member({ browser }, use) {
    const page = await browser.newPage({ baseURL: ownerSandbox().baseURL, storageState: { cookies: [], origins: [] } });
    try {
      await restrictToOwner(page.context());
      await use(page);
    } finally {
      await page.close();
    }
  },
});

function details(page: Page) {
  return page.getByRole("region", { name: "Project details", exact: true });
}

function stage(page: Page) {
  return details(page).getByRole("combobox", { name: "Stage", exact: true });
}

function priority(page: Page) {
  return details(page).getByRole("combobox", { name: "Priority", exact: true });
}

async function importFile(page: Page) {
  const file = { name: "workbench-tray.scad", mimeType: "text/plain", buffer: Buffer.from("cube([18, 12, 3]);\n") };
  await page.goto(library);
  await page.getByRole("link", { name: "Add to Library", exact: true }).click();
  await page.getByLabel("Choose files", { exact: true }).setInputFiles(file);
  const review = page.getByRole("form", { name: "Review import", exact: true });
  await review.getByLabel("Project name", { exact: true }).fill(title);
  await review.getByRole("button", { name: "Save to Library", exact: true }).click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  const model = page.getByRole("region", { name: "Model 1", exact: true });
  const revision = model.getByRole("group", { name: `${file.name}, revision 1`, exact: true });
  await expect(revision.getByRole("link", { name: "Download original", exact: true })).toBeVisible();
  return new URL(page.url()).pathname;
}

async function saveOrganization(page: Page, change: () => Promise<unknown>) {
  const [response] = await Promise.all([
    page.waitForResponse(
      (reply) =>
        reply.request().method() === "PATCH" &&
        /^\/api\/projects\/library\/[^/]+\/organization$/.test(new URL(reply.url()).pathname),
    ),
    change(),
  ]);
  expect(response.status()).toBe(200);
}

type Status = "active" | "completed" | "set_aside";
type StatusAction = "Complete" | "Reopen" | "Set aside" | "Resume";

async function expectStatus(page: Page, savedStatus: Status) {
  const status = details(page).getByRole("status", { name: "Status", exact: true });
  await expect(status).toBeVisible();
  await expect(status).toHaveAttribute("data-status", savedStatus);
}

async function expectReadyProject(page: Page, savedStatus: Status) {
  await expect(stage(page)).toHaveValue("ready");
  await expect(priority(page)).toHaveValue("high");
  await expectStatus(page, savedStatus);
}

async function changeStatus(editor: Page, reader: Page, action: StatusAction, savedStatus: Status) {
  await saveOrganization(editor, () => details(editor).getByRole("button", { name: action, exact: true }).click());
  await expectReadyProject(editor, savedStatus);
  await reader.reload();
  await expectReadyProject(reader, savedStatus);
}

async function expectCompletedInBothViews(page: Page, projectPath: string) {
  await page.goto(library);
  const results = page.getByRole("region", { name: "Saved projects", exact: true });
  const views = results.getByRole("group", { name: "Library view", exact: true });
  const link = page.getByRole("link", { name: title, exact: true });
  const project = results.getByRole("listitem").filter({ has: link });
  for (const layout of ["Gallery", "List"]) {
    const view = views.getByRole("button", { name: layout, exact: true });
    await view.click();
    await expect(view).toHaveAttribute("aria-pressed", "true");
    for (const fact of ["Ready", "High", "Complete"]) {
      await expect(project.getByText(fact, { exact: true })).toBeVisible();
    }
  }
  await project.locator(link).click();
  await expect(page).toHaveURL(projectPath);
}

test("an imported project with optional organization keeps its shared stage and priority through status changes", async ({
  page: admin,
  member,
}) => {
  const projectPath = await importFile(admin);
  await expect(stage(admin).getByRole("option", { name: "Not set", exact: true })).toHaveJSProperty("selected", true);
  await expect(priority(admin)).toHaveValue("normal");
  await expectStatus(admin, "active");

  await saveOrganization(admin, () => stage(admin).selectOption("ready"));
  await saveOrganization(admin, () => priority(admin).selectOption("high"));
  await expectReadyProject(admin, "active");
  await joinWorkshop(admin, member, "Rowan Reed", projectPath);
  await expectReadyProject(member, "active");

  await changeStatus(member, admin, "Complete", "completed");
  await expectCompletedInBothViews(admin, projectPath);
  await changeStatus(admin, member, "Reopen", "active");
  await changeStatus(member, admin, "Set aside", "set_aside");
  await changeStatus(admin, member, "Resume", "active");
});
