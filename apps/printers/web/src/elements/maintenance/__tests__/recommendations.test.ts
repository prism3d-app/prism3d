import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { Printer, Task } from "../api";
import type { Recommendation } from "../wire";
import { admin, answer, atlas, calendarTask, mount, user } from "./fixture";

const logPath = "/api/printers/maintenance";
const settingsPath = `/api/printers/${atlas.id}/maintenance-recommendations`;
const panel = { name: "Recommended tasks" };
const inventedRange: Recommendation = {
  maker: "Example Fabrication",
  source_url: "https://docs.fabrication.example/printer/maintenance?rev=2#inspection",
  min: 2,
  max: 5,
  unit: "weeks",
  uses_default: true,
  paused: false,
};
const rangedTask = {
  ...calendarTask,
  id: "inspection",
  work: "Inspect cover",
  part: null,
  interval_count: 3.5,
  interval_unit: "weeks",
  recommendation: inventedRange,
} satisfies Task;
const printer: Printer = { ...atlas, model: "Invented Model", recommendations: { enabled: true, needs_hours: false } };
const unknown: Printer = { ...printer, recommendations: { enabled: true, needs_hours: true } };

test("a User can see maker guidance and use Maintenance without answering the unknown-hours prompt", async () => {
  const { screen } = mount(() => answer([], [rangedTask], [unknown]), { session: user, printer: atlas.id });
  const recommendations = await screen.findByRole("region", panel);
  const hours = within(screen.getByRole("region", { name: "Print hours" }));
  const row = screen.getByRole("article", { name: rangedTask.work });
  const task = within(row);
  expect(recommendations.getAttribute("data-maintenance-recommendations")).toBe("on");
  expect(Boolean(recommendations.querySelector("[data-recommendations-needs-hours]")?.textContent?.trim())).toBe(true);
  expect(within(recommendations).queryByText("Manage", { selector: "summary" })).toBeNull();
  expect(within(recommendations).queryByRole("button", { name: "Enter hours" })).toBeNull();
  expect(hours.queryByRole("button")).toBeNull();
  expect(task.queryByRole("button", { name: `Change interval: ${rangedTask.work}` })).toBeNull();
  expect(task.getByRole("link", { name: "Example Fabrication’s page" }).getAttribute("href")).toBe(
    "https://docs.fabrication.example/printer/maintenance?rev=2#inspection",
  );
  const summary = row.querySelector("[data-recommendation-summary]");
  const published = summary?.querySelectorAll("data:not([data-recommendation-midpoint])");
  expect(Array.from(published ?? [], (datum) => datum.getAttribute("value"))).toEqual(["2", "5"]);
  expect(summary?.querySelector("[data-recommendation-midpoint]")?.getAttribute("value")).toBe("3.5");
  expect(row.getAttribute("data-task-recommendation")).toBe("default");
  expect(row.querySelector('[data-reminder-baseline="created"] time')?.getAttribute("datetime")).toBe("2024-01-31");
  expect(task.getByRole("button", { name: "Mark done" }).hasAttribute("disabled")).toBe(false);
});

test("only supported printers have a Recommended tasks card", async () => {
  const { screen } = mount(() => answer([]), { session: admin, printer: atlas.id });
  await screen.findByRole("region", { name: "Tasks" });
  expect(screen.queryByRole("region", panel)).toBeNull();
});

test("a fixed recommendation links to its own guidance and opens the individual editor without a midpoint", async () => {
  const fixed: Task = {
    ...rangedTask,
    id: "station",
    work: "Inspect station",
    interval_count: 7,
    recommendation: {
      ...inventedRange,
      min: 7,
      max: 7,
      source_url: "https://docs.fabrication.example/printer/maintenance#station",
    },
  };
  const { screen } = mount(() => answer([], [rangedTask, fixed], [printer]), { session: admin, printer: atlas.id });
  const row = await screen.findByRole("article", { name: fixed.work });
  expect(row.querySelector("[data-recommendation-midpoint]")).toBeNull();
  expect(within(row).getByRole("link").getAttribute("href")).toBe(
    "https://docs.fabrication.example/printer/maintenance#station",
  );
  fireEvent.click(within(row).getByRole("button", { name: `Edit task: ${fixed.work}` }));
  const editor = await screen.findByRole("form", { name: "Edit task" });
  expect(within(editor).getByRole<HTMLInputElement>("spinbutton", { name: "Every" }).valueAsNumber).toBe(7);
});

test("an Admin can open the existing Print hours form from recommendations or leave it unanswered", async () => {
  const { screen } = mount(() => answer([], [rangedTask], [unknown]), { session: admin, printer: atlas.id });
  const region = within(await screen.findByRole("region", panel));
  expect(screen.getByRole("region", { name: "Printer history" }).getAttribute("aria-label")).toBe("Printer history");
  fireEvent.click(region.getByRole("button", { name: "Enter hours" }));
  const form = within(await screen.findByRole("form", { name: `Print hours for ${atlas.name}` }));
  expect(form.getByRole<HTMLInputElement>("spinbutton", { name: "Print hours so far" }).value).toBe("");
  fireEvent.click(form.getByRole("button", { name: "Cancel" }));
  expect((await screen.findByRole("region", panel)).hasAttribute("data-maintenance-recommendations")).toBe(true);
});

function manageToggle(region: HTMLElement) {
  const card = within(region);
  const summary = card.getByText("Manage", { selector: "summary" });
  fireEvent.click(summary);
  return card.getByRole("switch", panel);
}

test("pausing recommendations leaves custom tasks active, and resuming keeps individually disabled tasks off", async () => {
  const retainedOff: Task = { ...rangedTask, id: "off", work: "Check clamps", enabled: false };
  let enabled = true;
  const { screen } = mount(
    (url, init) => {
      if (url === logPath) {
        const tasks = [rangedTask, retainedOff].map((task) => ({
          ...task,
          recommendation: { ...inventedRange, paused: !enabled },
        }));
        return answer([], [...tasks, calendarTask], [{ ...printer, recommendations: { enabled, needs_hours: false } }]);
      }
      expect(url).toBe(settingsPath);
      expect(init.method).toBe("PUT");
      expect(new Headers(init.headers).get("X-Prism3D-If-Maintenance-Access")).toBe("grace:2");
      expect(JSON.parse(String(init.body))).toEqual({ enabled: !enabled });
      enabled = !enabled;
      return new Response(null, { status: 204 });
    },
    { session: admin, printer: atlas.id },
  );
  const toggle = manageToggle(await screen.findByRole("region", panel));
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  const task = (name: string) => screen.getByRole("article", { name });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(task(rangedTask.work).getAttribute("data-task-state")).toBe("paused");
  expect(within(task(rangedTask.work)).queryByRole("button", { name: "Mark done" })).toBeNull();
  expect(task(retainedOff.work).getAttribute("data-task-state")).toBe("paused");
  expect(task(calendarTask.work).getAttribute("data-task-state")).toBe("due");
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  expect(task(rangedTask.work).getAttribute("data-task-state")).toBe("due");
  expect(task(retainedOff.work).getAttribute("data-task-state")).toBe("off");
});

test("a failed printer-wide toggle shows a retryable error instead of showing an unconfirmed setting", async () => {
  let response = 500;
  let enabled = true;
  const { screen } = mount(
    (url) => {
      if (url === logPath) return answer([], [], [{ ...printer, recommendations: { enabled, needs_hours: false } }]);
      if (url !== settingsPath) return new Response(null, { status: 404 });
      if (response === 204) enabled = false;
      return new Response(null, { status: response });
    },
    { session: admin, printer: atlas.id },
  );
  const toggle = manageToggle(await screen.findByRole("region", panel));
  fireEvent.click(toggle);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("failed");
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  response = 204;
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the due overview leaves out paused recommendations even when their individual setting is on", async () => {
  const paused: Task = { ...rangedTask, recommendation: { ...inventedRange, paused: true } };
  const { screen } = mount(() => answer([], [paused, calendarTask], [printer]));
  const due = within(await screen.findByRole("region", { name: "Due" }));
  expect(due.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual([calendarTask.work]);
  expect(screen.queryByRole("article", { name: rangedTask.work })).toBeNull();
});

const hourlyRange: Recommendation = { ...inventedRange, min: 21, max: 24, unit: "hours" };
const hourlyTask = {
  ...rangedTask,
  interval_count: null,
  interval_unit: null,
  interval_hours: 22.5,
  due_on: null,
  recommendation: hourlyRange,
} satisfies Task;
test.each([
  { task: rangedTask, field: "Every", defaultValue: 3.5, editedValue: 6.5, enabled: true },
  { task: hourlyTask, field: "Print hours between reminders", defaultValue: 22.5, editedValue: 27.5, enabled: false },
])("the $field editor round-trips half intervals and independent reminder settings", async (example) => {
  const { task, field, defaultValue, editedValue, enabled } = example;
  const settings = { ...printer, recommendations: { enabled: false, needs_hours: false } };
  let saved: Task & { readonly recommendation: Recommendation } = {
    ...task,
    recommendation: { ...task.recommendation, paused: true },
  };
  const { screen } = mount(
    (url, init) => {
      if (url === logPath) return answer([], [saved], [settings]);
      expect(url).toBe(`/api/printers/${atlas.id}/maintenance-tasks/${task.id}`);
      expect(init.method).toBe("PUT");
      const intervals = {
        interval_count: task === rangedTask ? editedValue : null,
        interval_unit: task.interval_unit,
        interval_hours: task === hourlyTask ? editedValue : null,
      };
      expect(JSON.parse(String(init.body))).toEqual({
        task: { work: task.work, part: task.part, ...intervals },
        enabled,
      });
      saved = { ...saved, ...intervals, enabled, recommendation: { ...saved.recommendation, uses_default: false } };
      return new Response(null, { status: 204 });
    },
    { session: admin, printer: atlas.id },
  );
  const edit = { name: `Change interval: ${task.work}` };
  fireEvent.click(await screen.findByRole("button", edit));
  const editor = await screen.findByRole("form", { name: "Edit task" });
  const form = within(editor);
  expect(editor.getAttribute("data-task-recommendation")).toBe("default");
  expect(form.getByRole("link").getAttribute("href")).toBe(inventedRange.source_url);
  const input = form.getByRole<HTMLInputElement>("spinbutton", { name: field });
  const reminder = form.getByRole<HTMLSelectElement>("combobox", { name: "Reminder" });
  expect(input.valueAsNumber).toBe(defaultValue);
  expect(reminder.value).toBe("on");
  fireEvent.input(input, { target: { value: String(editedValue) } });
  expect(input.validity.valid).toBe(true);
  if (!enabled) fireEvent.change(reminder, { target: { value: "off" } });
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  const row = await screen.findByRole("article", { name: task.work });
  await waitFor(() => expect(row.getAttribute("data-task-recommendation")).toBe("changed"));
  fireEvent.click(within(row).getByRole("button", edit));
  const reopened = within(await screen.findByRole("form", { name: "Edit task" }));
  expect(reopened.getByRole<HTMLInputElement>("spinbutton", { name: field }).valueAsNumber).toBe(editedValue);
  expect(reopened.getByRole<HTMLSelectElement>("combobox", { name: "Reminder" }).value).toBe(enabled ? "on" : "off");
});
