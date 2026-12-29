import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { Entry, Printer, Task } from "../api";
import { admin, answer, atlas, calendarTask, entry, mockToday, mount, unavailableHours } from "./fixture";

const printer: Printer = {
  ...atlas,
  print_hours: { ...unavailableHours, source: "observed", seconds: 37_800, partial: true },
};
const tasksUrl = "/api/printers/atlas/maintenance-tasks";
const maintenanceUrl = "/api/printers/maintenance";
const interval = { name: "Print hours between reminders" };
const hourly: Task = {
  ...calendarTask,
  id: "rails",
  work: "Grease the rails",
  part: null,
  interval_hours: 10,
  interval_count: null,
  interval_unit: null,
  due_on: null,
  due_at_print_seconds: 36_000,
  print_seconds_remaining: -1_800,
};
const combined: Task = {
  ...hourly,
  interval_count: 1,
  interval_unit: "months",
  due_on: "2024-04-01",
};

test("an earlier print-hour trigger puts a combined task in Due without changing its calendar date", async () => {
  const { screen } = mount(() => answer([], [combined], [printer]));
  const due = within(await screen.findByRole("region", { name: "Due" }));
  const task = due.getByRole("article", { name: hourly.work });
  expect(task.getAttribute("data-task-state")).toBe("due");
  expect(task.querySelector("time")?.getAttribute("datetime")).toBe("2024-04-01");
  expect(Array.from(task.querySelectorAll("data"), (datum) => datum.value)).toEqual(["-1800", "36000"]);
  expect(within(task).getByRole("link", { name: atlas.name }).getAttribute("href")).toBe(
    "/printers/maintenance?printer=atlas",
  );
});

test("Coming up sorts calendar dates first, then measured print hours, then reminders without a known baseline", async () => {
  const tasks: readonly Task[] = [
    { ...hourly, id: "missing", work: "Missing baseline", is_due: false, print_seconds_remaining: null },
    { ...hourly, id: "b", work: "Close", is_due: false, print_seconds_remaining: 3_600 },
    { ...hourly, id: "c", work: "Further away", is_due: false, print_seconds_remaining: 7_200 },
    { ...calendarTask, due_on: "2024-04-01", is_due: false },
    { ...combined, id: "d", work: "Longer calendar interval", due_on: "2024-05-01", is_due: false },
  ];
  const { screen } = mount(() => answer([], tasks, [printer]));
  const coming = within(await screen.findByRole("region", { name: "Coming up" }));
  expect(coming.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual([
    calendarTask.work,
    "Longer calendar interval",
    "Close",
    "Further away",
    "Missing baseline",
  ]);
});

test.each([
  { selected: printer, kind: "no-baseline", task: { ...hourly, last_done_on: "2024-02-28" } },
  { selected: atlas, kind: "no-total", task: hourly },
])("a missing baseline shows $kind without making the task due", async ({ selected, kind, task }) => {
  const unknown: Task = { ...task, is_due: false, due_at_print_seconds: null, print_seconds_remaining: null };
  const { screen } = mount(() => answer([], [unknown], [selected]));
  const upcoming = within(await screen.findByRole("region", { name: "Coming up" }));
  const row = upcoming.getByRole("article", { name: task.work });
  expect(row.getAttribute("data-task-state")).toBe("scheduled");
  expect(Boolean(row.querySelector(`[data-hours-reminder="${kind}"]`)?.textContent?.trim())).toBe(true);
});

test("an Admin creates a combined reminder with both entered intervals", async () => {
  let tasks: readonly Task[] = [];
  const { screen } = mount(
    (url, init) => {
      if (url === maintenanceUrl) return answer([], tasks, [printer]);
      if (url !== tasksUrl || init.method !== "POST") return new Response(null, { status: 404 });
      expect(JSON.parse(String(init.body))).toEqual({
        task: { work: hourly.work, part: null, interval_count: 3, interval_unit: "weeks", interval_hours: 25 },
        last_done_on: null,
      });
      tasks = [{ ...combined, interval_count: 3, interval_unit: "weeks", interval_hours: 25, is_due: false }];
      return new Response(null, { status: 201 });
    },
    { session: admin, printer: atlas.id },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add task" }));
  const form = await screen.findByRole("form", { name: "Add task" });
  const fields = within(form);
  fireEvent.input(fields.getByRole("textbox", { name: "Task" }), { target: { value: hourly.work } });
  fireEvent.input(fields.getByRole("spinbutton", { name: "Every" }), { target: { value: "3" } });
  fireEvent.change(fields.getByRole("combobox", { name: "Calendar unit" }), { target: { value: "weeks" } });
  fireEvent.click(fields.getByRole("radio", { name: "Whichever comes first" }));
  const hours = await fields.findByRole("spinbutton", interval);
  expect(Boolean(form.querySelector('[data-repeat-note="either"]')?.textContent?.trim())).toBe(true);
  fireEvent.input(hours, { target: { value: "25" } });
  fireEvent.click(fields.getByRole("button", { name: "Add task" }));
  expect((await screen.findByRole("article", { name: hourly.work })).getAttribute("data-task-state")).toBe("scheduled");
});

test("switching a combined reminder to hours only does not send its inactive calendar fields", async () => {
  let stored = combined;
  const { screen, node } = mount(
    (url, init) => {
      if (url === maintenanceUrl) return answer([], [stored], [printer]);
      if (url !== `${tasksUrl}/${hourly.id}` || init.method !== "PUT") return new Response(null, { status: 404 });
      expect(JSON.parse(String(init.body))).toEqual({
        task: { work: hourly.work, part: null, interval_count: null, interval_unit: null, interval_hours: 10 },
        enabled: true,
      });
      stored = hourly;
      return new Response(null, { status: 204 });
    },
    { session: admin, printer: atlas.id },
  );
  fireEvent.click(await screen.findByRole("button", { name: `Edit task: ${hourly.work}` }));
  const form = within(await screen.findByRole("form", { name: "Edit task" }));
  expect(form.getByRole<HTMLInputElement>("radio", { name: "Whichever comes first" }).checked).toBe(true);
  fireEvent.click(form.getByRole("radio", { name: "Print hours" }));
  await node.updateComplete;
  expect(form.queryByRole("combobox", { name: "Calendar unit" })).toBeNull();
  expect(form.getByRole<HTMLInputElement>("spinbutton", interval).valueAsNumber).toBe(10);
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(screen.getByRole("article", { name: hourly.work }).querySelector("time")).toBeNull());
});

test("a refusal to schedule without print hours leaves the Admin’s draft in the editor", async () => {
  const { screen } = mount(
    (url) => {
      if (url === maintenanceUrl) return answer([]);
      if (url === tasksUrl) return Response.json({ code: "maintenance_hours_required" }, { status: 422 });
      return new Response(null, { status: 404 });
    },
    { session: admin, printer: atlas.id },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add task" }));
  const form = within(await screen.findByRole("form", { name: "Add task" }));
  fireEvent.input(form.getByRole("textbox", { name: "Task" }), { target: { value: hourly.work } });
  fireEvent.click(form.getByRole("radio", { name: "Print hours" }));
  const hours = await form.findByRole<HTMLInputElement>("spinbutton", interval);
  fireEvent.input(hours, { target: { value: "18" } });
  fireEvent.click(form.getByRole("button", { name: "Add task" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("maintenance_hours_required");
  expect(hours.valueAsNumber).toBe(18);
});

test("an interval accepts up to 9999 print hours in whole or half-hour increments", async () => {
  const { screen } = mount(() => answer([], [], [printer]), { session: admin, printer: atlas.id });
  fireEvent.click(await screen.findByRole("button", { name: "Add task" }));
  const form = within(await screen.findByRole("form", { name: "Add task" }));
  fireEvent.click(form.getByRole("radio", { name: "Print hours" }));
  const hours = await form.findByRole<HTMLInputElement>("spinbutton", interval);
  fireEvent.input(hours, { target: { value: "10000" } });
  expect(hours.validity.rangeOverflow).toBe(true);
  fireEvent.input(hours, { target: { value: "3.25" } });
  expect(hours.validity.stepMismatch).toBe(true);
  fireEvent.input(hours, { target: { value: "3.5" } });
  expect(hours.validity.valid).toBe(true);
  fireEvent.input(hours, { target: { value: "9999" } });
  expect(hours.validity.valid).toBe(true);
});

test("a backdated completion keeps the combined reminder scheduled when historical hours are unavailable", async () => {
  let task = combined;
  let completion: Entry | undefined;
  const { screen } = mount((url, init) => {
    if (url === `${tasksUrl}/${hourly.id}/complete` && init.method === "POST") {
      completion = { ...entry, task_id: hourly.id, performed_on: mockToday };
      task = { ...combined, is_due: false, last_done_on: mockToday, print_seconds_remaining: 36_000 };
      return Response.json(entry.id, { status: 201 });
    }
    if (url === `/api/printers/atlas/maintenance/${entry.id}` && init.method === "PUT" && completion) {
      expect(JSON.parse(String(init.body)).performed_on).toBe("2024-02-28");
      completion = { ...completion, performed_on: "2024-02-28" };
      task = { ...task, last_done_on: "2024-02-28", due_at_print_seconds: null, print_seconds_remaining: null };
      return new Response(null, { status: 204 });
    }
    return answer(completion ? [completion] : [], [task], [printer]);
  });
  const due = within(await screen.findByRole("region", { name: "Due" }));
  fireEvent.click(due.getByRole("button", { name: "Mark done" }));
  const upcoming = within(await screen.findByRole("region", { name: "Coming up" }));
  fireEvent.click(await upcoming.findByRole("button", { name: "Add details" }));
  const details = within(await screen.findByRole("form", { name: "Add details" }));
  fireEvent.input(details.getByLabelText("Date"), { target: { value: "2024-02-28" } });
  fireEvent.click(details.getByRole("button", { name: "Save changes" }));
  await waitFor(() => {
    const section = within(screen.getByRole("region", { name: "Coming up" }));
    const row = section.getByRole("article", { name: hourly.work });
    expect(Boolean(row.querySelector('[data-hours-reminder="no-baseline"]')?.textContent?.trim())).toBe(true);
  });
});

test("an hour task that becomes due again can be marked done with a previous completion still visible", async () => {
  const recorded: Entry = { ...entry, task_id: hourly.id, performed_on: mockToday };
  let completion = false;
  const { screen } = mount((url, init) => {
    if (url === `${tasksUrl}/${hourly.id}/complete` && init.method === "POST") {
      completion = true;
      return Response.json(recorded.id, { status: 201 });
    }
    return completion
      ? answer([recorded], [{ ...hourly, last_done_on: mockToday }], [printer])
      : answer([], [hourly], [printer]);
  });
  const due = within(await screen.findByRole("region", { name: "Due" }));
  fireEvent.click(due.getByRole("button", { name: "Mark done" }));
  await due.findByRole("button", { name: "Add details" });
  expect(due.getByRole("button", { name: "Mark done" })).not.toBeNull();
});
