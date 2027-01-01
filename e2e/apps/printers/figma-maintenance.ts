import { expect, type Locator, type Page } from "@playwright/test";
import {
  admin,
  atlas,
  calendarTask,
  entry,
  mockToday,
  user,
} from "../../../apps/printers/web/src/elements/maintenance/__tests__/records";
import type { Log, Task } from "../../../apps/printers/web/src/elements/maintenance/api";
import { checkControls, checkTextLink } from "../figma/controls";
import { measure } from "../figma/measure";
import { workshopApi } from "./workshop-fixture";

const tag = "printers-maintenance";
const upcoming: Task = {
  ...calendarTask,
  id: "cover",
  work: "Inspect cover",
  part: null,
  last_done_on: "2024-02-20",
  due_on: "2024-03-20",
  is_due: false,
  recommendation: {
    maker: "Example",
    source_url: "https://maker.example/cover",
    min: 1,
    max: 1,
    unit: "months",
    uses_default: true,
    paused: false,
  },
};

async function secondary(row: Locator, name: string, phone: boolean) {
  const button = row.getByRole("button", { name, exact: true });
  await expect(button).toBeEnabled();
  expect(await measure(button, "root", tag)).toMatchObject({
    height: 40,
    stroke: "--line",
    fill: "--surface",
    color: "--ink",
  });
  await expect(button).toHaveCSS("border-width", "1px");
  if (phone) {
    const bottom = await row
      .getByRole("paragraph")
      .or(row.getByRole("link", { name: atlas.name }))
      .last()
      .evaluate((text) => text.getBoundingClientRect().bottom);
    expect(await button.evaluate((node) => node.getBoundingClientRect().top)).toBeGreaterThanOrEqual(bottom);
  }
  return button;
}

export async function checkMaintenance(page: Page, role: "user" | "admin", phone: boolean) {
  const { access } = role === "user" ? user : admin;
  const other = { ...entry, id: "oiled", work: "Oiled rods", author_id: "lee", can_correct: role === "admin" };
  const log: Log = { today: mockToday, printers: [atlas], tasks: [calendarTask, upcoming], entries: [entry, other] };
  await workshopApi(page, () => [], { access });
  await page.route("**/api/printers/maintenance", (route) => route.fulfill({ json: log }));
  await page.route("**/api/printers/maintenance-preference", (route) =>
    route.fulfill({ json: { default_group: "due", profile_scope: access.profile } }),
  );
  await page.goto("/printers/maintenance");
  const recent = page.getByRole("region", { name: "Recent work" });
  const own = recent.getByRole("article", { name: entry.work });
  const theirs = recent.getByRole("article", { name: other.work });
  const correct = await secondary(own, "Correct", phone);
  await expect(theirs).toBeVisible();
  if (role === "admin") await secondary(theirs, "Correct", phone);
  else await expect(theirs.getByRole("button", { name: "Correct" })).toHaveCount(0);
  await tabToAction(own.getByRole("link", { name: atlas.name }), correct);
  // Map the shared secondary action's interactive states once per publication.
  if (role === "user" && !phone) await checkControls(page, tag, { secondary: correct });

  await checkTasks(page, "due", phone);
  await page.getByRole("button", { name: "Printer", exact: true }).click();
  await checkTasks(page, "printer", phone);

  await page.getByRole("link", { name: `Open ${atlas.name}` }).click();
  const tasks = page.getByRole("region", { name: "Tasks", exact: true });
  const next = tasks.getByRole("article", { name: upcoming.work });
  await secondary(next, "Mark done", phone);
  const edit = next.getByRole("button", { name: `Edit task: ${upcoming.work}` });
  await expect(edit).toHaveCount(role === "admin" ? 1 : 0);
  const history = page.getByRole("region", { name: "Printer history" });
  await secondary(history.getByRole("article", { name: entry.work }), "Correct", phone);
}

async function checkTasks(page: Page, group: "due" | "printer", phone: boolean) {
  const region = (name: string) =>
    page.getByRole("region", { name: group === "printer" ? atlas.name : name, exact: true });
  const due = region("Due").getByRole("article", { name: calendarTask.work });
  const next = region("Coming up").getByRole("article", { name: upcoming.work });
  await secondary(due, "Mark done", phone);
  const mark = await secondary(next, "Mark done", phone);
  const maker = next.getByRole("link", { name: "Example’s page" });
  await checkTextLink(tag, maker);
  if (group === "due") {
    const printer = next.getByRole("link", { name: atlas.name });
    await checkTextLink(tag, printer);
    await printer.press("Tab");
    await expect(maker).toBeFocused();
  }
  await tabToAction(maker, mark);
}

async function tabToAction(link: Locator, button: Locator) {
  await link.press("Tab");
  await expect(button).toBeFocused();
  expect(await measure(button, "focus", tag)).toMatchObject({ ring: "--accent", outline: "2px", offset: "2px" });
}
