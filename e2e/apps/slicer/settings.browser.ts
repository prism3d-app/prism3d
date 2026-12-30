import { expect, test } from "@playwright/test";
import { userSession } from "../session";

const profile = "6d0b8248-2505-4f66-8494-ce5f5bbf5ecc";
const preference = "/api/slicer/browser-engines";
const initial = "00000000-0000-0000-0000-000000000000";

test("keyboard toggles persist one, several or no engines without starting one", async ({ page }) => {
  await userSession(page, profile);
  const unexpected: string[] = [];
  let value = { profile_scope: profile, revision: initial, enabled: [] as string[] };
  const writes: string[][] = [];
  page.on("worker", (worker) => unexpected.push(worker.url()));
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path !== preference && (path.startsWith("/api/slicer/") || /\.(?:wasm|worker\.js)$/.test(path))) {
      unexpected.push(path);
    }
  });
  await page.route(`**${preference}`, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: value });
    expect(route.request().method()).toBe("PUT");
    const draft = route.request().postDataJSON() as typeof value;
    expect(draft).toMatchObject({ profile_scope: profile, revision: value.revision });
    writes.push(draft.enabled);
    const revision = `00000000-0000-0000-0000-${String(writes.length).padStart(12, "0")}`;
    value = { ...draft, revision };
    return route.fulfill({ json: value });
  });

  await page.goto("/workspace/slicer?element=slicer-settings");
  const panel = page.getByRole("region", { name: "Browser engines" });
  const first = panel.getByRole("switch", { name: "First fixture engine" });
  const second = panel.getByRole("switch", { name: "Second fixture engine" });
  const restricted = panel.getByRole("switch", { name: "Policy-restricted fixture" });
  await expect(restricted).toBeDisabled();
  await expect(restricted).toHaveAccessibleDescription(/Restricted by host policy/);
  await expect(first).toHaveAccessibleDescription("Test printer · 0.4 mm");
  await expect(panel.getByText(/No browser engines enabled/)).toBeVisible();
  await first.press("Space");
  await expect(first).toBeChecked();
  await expect(first).toBeFocused();
  await second.press("Space");
  await expect(second).toBeChecked();
  await page.reload();
  await expect(first).toBeChecked();
  await expect(second).toBeChecked();
  await first.press("Space");
  await expect(first).not.toBeChecked();
  await second.press("Space");
  await expect(panel.getByText(/No browser engines enabled/)).toBeVisible();
  expect(writes).toEqual([["fixture-one"], ["fixture-one", "fixture-two"], ["fixture-two"], []]);
  expect(unexpected).toEqual([]);
});
