import { expect, type Page } from "@playwright/test";
import type { Project } from "../../../apps/projects/web/src/screen/library";
import type { DiscoverSettings } from "../../../apps/projects/web/src/settings/discover/api";
import { expectCleanVisits, expectNoReturn, leavePage, watchVisits } from "../visits";
import { answerDestinations, answerRead, importHeaders, libraryApi, test, uploadForm } from "./fixtures";

const clamp: Project = {
  id: "clamp",
  title: "Bench clamp",
  source_url: null,
  creator: null,
  license: null,
  file_name: "clamp.step",
  original: { file_name: "clamp.step", size: 64, sha256: "a".repeat(64) },
  revision_id: "initial",
  location_id: "workshop",
  location_name: "Workshop Library",
  location_revision: "one",
  can_move: true,
  organization: { stage: null, priority: "normal", status: "active" },
};

async function serve(page: Page) {
  await answerDestinations(page);
  await answerRead(page, `${libraryApi}/clamp`, clamp);
  await answerRead(page, `${libraryApi}/clamp/files`, { generation: 1, models: [], files: [] });
  await page.route(`**${libraryApi}/clamp/working-directory`, (route) => route.fulfill({ status: 404 }));
  await answerRead(page, "/api/projects/discover/settings", {
    providers: [],
    default_provider: "searxng",
    credentials_available: true,
    communities: [{ domain: "printables.com", name: "Printables", custom: false }],
  } satisfies DiscoverSettings);
  await answerRead(page, "/api/projects/discover/searxng", { available: ["DuckDuckGo"], selected: ["DuckDuckGo"] });
  await page.route("**/api/projects/artifacts", (route) =>
    route.fulfill({ headers: importHeaders, json: { artifacts: [] } }),
  );
  await watchVisits(page);
}

for (const [address, heading] of [
  ["/workspace/library", "No saved projects yet"],
  ["/workspace/library/import", "Other places to get files"],
  ["/workspace/library/projects/clamp", "clamp.step"],
  ["/printers/queue/uploads", "Your print uploads"],
] as const) {
  test(`opening and leaving ${address} repeatedly leaves nothing running`, async ({ page }) => {
    await serve(page);
    await page.goto(address);
    await expectCleanVisits(page, () => expect(page.getByRole("heading", { name: heading })).toBeVisible());
  });
}

test("opening and leaving Discover repeatedly leaves nothing running", async ({ page }) => {
  await serve(page);
  await page.goto("/workspace/discover");
  await expectCleanVisits(page, () =>
    expect(page.getByRole("searchbox", { name: "Search model sites" })).toBeVisible(),
  );
});

test("an import that finishes after leaving does not bring Projects back", async ({ page }) => {
  await serve(page);
  const upload = Promise.withResolvers<void>();
  await page.route(`**${libraryApi}/grouped`, async (route) => {
    const plan = JSON.parse(String((await uploadForm(route.request())).get("plan")));
    const entry = { id: plan.destination.initial_entry_id, file_id: "file", revision_id: "initial", model_id: "clamp" };
    await upload.promise;
    await route.fulfill({ status: 201, json: { project_id: "clamp", entries: [entry] } });
  });
  await page.goto("/workspace/library/import");
  await page.getByLabel("Choose files", { exact: true }).setInputFiles({
    name: "clamp.scad",
    mimeType: "text/plain",
    buffer: Buffer.from("cylinder(h=8, r=1);\n"),
  });
  const sent = page.waitForRequest(`**${libraryApi}/grouped`);
  await page.getByRole("button", { name: "Save to Library" }).click();
  await sent;
  const answered = page.waitForResponse(`**${libraryApi}/grouped`);
  await leavePage(page);
  await page.evaluate(() => history.pushState(null, "", "/filament/spools"));
  upload.resolve();
  await answered;
  await expectNoReturn(page, "/filament/spools");
});
