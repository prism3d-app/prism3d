import { expect, setSystemTime, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { maintenancePreference } from "../../../settings/preferences";
import type { Entry, Task } from "../api";
import { admin, answer, atlas, calendarTask, entry, mockToday, mount, user } from "./fixture";

test("the empty log can add backdated work and resolve the signed-in author's name", async () => {
  let entries: readonly Entry[] = [];
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance") return answer(entries);
    if (url === "/api/printers/atlas/maintenance" && init.method === "POST") {
      expect(new Headers(init.headers).get("X-Prism3D-If-Maintenance-Access")).toBe("grace:2");
      expect(JSON.parse(String(init.body))).toEqual({
        work: entry.work,
        performed_on: "2024-12-12",
        part: "AMS 2",
        note: null,
      });
      entries = [{ ...entry, part: "AMS 2" }];
      return new Response(null, { status: 201 });
    }
    return new Response(null, { status: 404 });
  });
  await waitFor(() => expect(screen.getByRole("status").getAttribute("data-result")).toBe("empty-log"));
  fireEvent.click(screen.getByRole("button", { name: "Add entry" }));
  const form = within(await screen.findByRole("form", { name: "Add entry" }));
  fireEvent.input(form.getByLabelText("What was done"), { target: { value: entry.work } });
  fireEvent.input(form.getByLabelText("Date"), { target: { value: "2024-12-12" } });
  fireEvent.input(form.getByLabelText("Part of the printer (optional)"), { target: { value: "AMS 2" } });
  fireEvent.click(form.getByRole("button", { name: "Add entry" }));
  const saved = within(await screen.findByRole("article", { name: entry.work }));
  expect(saved.getByRole("link", { name: atlas.name }).getAttribute("href")).toBe(
    "/printers/maintenance?printer=atlas",
  );
  expect(saved.getByRole("heading").textContent).toBe("Cleaned the sheet · AMS 2");
  await saved.findByText("Grace", { exact: true });
});

test("a User can see another person's record without a correction action", async () => {
  const { screen } = mount(() => answer([{ ...entry, author_id: "ada", can_correct: false }]));
  const record = within(await screen.findByRole("article", { name: entry.work }));
  expect(record.queryAllByRole("button", { name: "Correct" })).toHaveLength(0);
});

test("retrying a failed history read can show that no printers are available", async () => {
  let available = false;
  const { screen } = mount(() =>
    available
      ? Response.json({ printers: [], entries: [], tasks: [], today: mockToday })
      : new Response(null, { status: 503 }),
  );
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("load_failed");
  available = true;
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.getByRole("status").getAttribute("data-result")).toBe("empty-fleet"));
  expect(screen.queryByRole("button", { name: "Add entry" })).toBeNull();
  expect(screen.queryByRole("navigation", { name: "History by printer" })).toBeNull();
});

test("visit grouping starts from the verified default, without saving a temporary selection", async () => {
  const { node, screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance-preference") {
      expect(init.method ?? "GET").toBe("GET");
      return Response.json({ default_group: "printer", profile_scope: user.access.profile });
    }
    return answer([], [calendarTask]);
  });
  const printer = await screen.findByRole("button", { name: "Printer", pressed: true });
  expect(printer.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "What’s due" }));
  expect(await screen.findByRole("region", { name: "Due" })).not.toBeNull();

  const host = node.parentElement;
  node.remove();
  host?.append(node);
  await screen.findByRole("button", { name: "Printer", pressed: true });
  expect(screen.getByRole("region", { name: atlas.name })).not.toBeNull();
});

test("grouping by printer sorts its scheduled work before turned-off tasks and shows the most recent work", async () => {
  const grease = { ...calendarTask, id: "grease", work: "Grease the rails", due_on: "2024-03-02", is_due: false };
  const turnedOff = { ...calendarTask, id: "fan", work: "Clean the fan", enabled: false, is_due: false };
  const { screen } = mount((url) =>
    url === "/api/printers/maintenance"
      ? answer([entry], [turnedOff, grease, calendarTask])
      : new Response(null, { status: 404 }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Printer", pressed: false }));
  const group = within(await screen.findByRole("region", { name: atlas.name }));
  expect(group.getAllByRole("article").map((row) => row.getAttribute("aria-label"))).toEqual([
    "Check desiccant",
    "Grease the rails",
    "Clean the fan",
  ]);
  expect(group.getByText(/Last done: Cleaned the sheet/)).toBeTruthy();
});

test("a late saved preference does not replace the visit's explicit selection", async () => {
  const pending = Promise.withResolvers<Response>();
  const { node, screen, runtime } = mount((url) => {
    if (url === "/api/printers/maintenance-preference") return pending.promise;
    return answer([], [calendarTask]);
  });
  fireEvent.click(await screen.findByRole("button", { name: "What’s due" }));
  const observed = Promise.withResolvers<void>();
  const read = runtime.watch(maintenancePreference, (value) => {
    if (value.status === "ready" && value.data?.group === "printer") observed.resolve();
  });
  try {
    pending.resolve(Response.json({ default_group: "printer", profile_scope: user.access.profile }));
    await observed.promise;
    await node.updateComplete;
    expect(screen.getByRole("button", { name: "What’s due" }).getAttribute("aria-pressed")).toBe("true");
  } finally {
    read.unsubscribe();
  }
});

test("an Admin adds a calendar task with an explicit last-done date", async () => {
  let tasks: readonly Task[] = [];
  const { screen } = mount(
    (url, init) => {
      if (url === "/api/printers/maintenance") return answer([], tasks);
      if (url === "/api/printers/atlas/maintenance-tasks" && init.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          task: {
            work: calendarTask.work,
            part: "AMS 2",
            interval_count: 2,
            interval_unit: "weeks",
            interval_hours: null,
          },
          last_done_on: "2024-02-23",
        });
        tasks = [{ ...calendarTask, interval_count: 2, interval_unit: "weeks", last_done_on: "2024-02-23" }];
        return new Response(null, { status: 201 });
      }
      return new Response(null, { status: 404 });
    },
    { session: admin, printer: atlas.id },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Add task" }));
  const form = within(await screen.findByRole("form", { name: "Add task" }));
  fireEvent.input(form.getByLabelText("Task"), { target: { value: calendarTask.work } });
  fireEvent.input(form.getByLabelText("Part of the printer (optional)"), { target: { value: "AMS 2" } });
  fireEvent.input(form.getByLabelText("Every"), { target: { value: "2" } });
  fireEvent.change(form.getByLabelText("Calendar unit"), { target: { value: "weeks" } });
  fireEvent.input(form.getByLabelText("Last done (optional)"), { target: { value: "2024-02-23" } });
  fireEvent.click(form.getByRole("button", { name: "Add task" }));
  const task = within(await screen.findByRole("article", { name: calendarTask.work }));
  expect(task.getByText(/Every 2 weeks/)).toBeTruthy();
});

test("an Admin can turn a reminder off and remove it without deleting its history", async () => {
  let tasks = [calendarTask];
  const prior = { ...entry, task_id: calendarTask.id };
  const { screen } = mount(
    (url, init) => {
      if (url === "/api/printers/maintenance") return answer([prior], tasks);
      if (url === "/api/printers/atlas/maintenance-tasks/desiccant") {
        if (init.method === "PUT") {
          expect(JSON.parse(String(init.body))).toMatchObject({ enabled: false });
          tasks = [{ ...calendarTask, enabled: false, is_due: false }];
        } else if (init.method === "DELETE") {
          tasks = [];
        } else {
          throw new Error(`Unexpected write: ${init.method}`);
        }
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
    { session: admin, printer: atlas.id },
  );
  const edit = { name: "Edit task: Check desiccant · AMS 2" };
  fireEvent.click(await screen.findByRole("button", edit));
  const form = within(await screen.findByRole("form", { name: "Edit task" }));
  fireEvent.change(form.getByLabelText("Reminder"), { target: { value: "off" } });
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  await screen.findByText(/Turned off/);
  const task = within(await screen.findByRole("article", { name: calendarTask.work }));
  expect(task.queryByRole("button", { name: "Mark done" })).toBeNull();
  fireEvent.click(task.getByRole("button", edit));
  const editor = within(await screen.findByRole("form", { name: "Edit task" }));
  fireEvent.click(editor.getByRole("button", { name: "Remove task" }));
  let confirm = within(await screen.findByRole("region", { name: "Remove task" }));
  fireEvent.click(confirm.getByRole("button", { name: "Cancel" }));
  const restored = within(await screen.findByRole("form", { name: "Edit task" }));
  expect(restored.getByLabelText<HTMLSelectElement>("Reminder").value).toBe("off");
  fireEvent.click(restored.getByRole("button", { name: "Remove task" }));
  confirm = within(await screen.findByRole("region", { name: "Remove task" }));
  fireEvent.click(confirm.getByRole("button", { name: "Remove task" }));
  await screen.findByText("No tasks scheduled.");
  expect(screen.getByRole("article", { name: prior.work })).toBeTruthy();
});

test("returning after UTC midnight refreshes the due list and resets a cached visit's grouping", async () => {
  setSystemTime(new Date("2024-03-01T23:58:00Z"));
  let today = "2024-03-01";
  const { node, screen, browser } = mount((url) => {
    if (url !== "/api/printers/maintenance") return new Response(null, { status: 404 });
    return Response.json({
      printers: [atlas],
      entries: [],
      tasks: [{ ...calendarTask, due_on: "2024-03-02", is_due: today === "2024-03-02" }],
      today,
    });
  });
  try {
    const upcoming = within(await screen.findByRole("region", { name: "Coming up" }));
    expect(upcoming.getByRole("article", { name: calendarTask.work })).toBeTruthy();
    today = "2024-03-02";
    setSystemTime(new Date("2024-03-02T01:00:00Z"));
    node.ownerDocument.dispatchEvent(new Event("visibilitychange"));
    const due = within(await screen.findByRole("region", { name: "Due" }));
    await due.findByRole("article", { name: calendarTask.work });
    fireEvent.click(screen.getByRole("button", { name: "Printer" }));
    await screen.findByRole("region", { name: atlas.name });
    browser.dispatchEvent(Object.assign(new PageTransitionEvent("pageshow"), { persisted: true }));
    await screen.findByRole("button", { name: "What’s due", pressed: true });
  } finally {
    setSystemTime();
  }
});

test("an unavailable addressed printer never borrows another printer's tasks", async () => {
  const { screen } = mount(() => answer([], [calendarTask]), { session: admin, printer: "removed" });
  await screen.findByText("This printer is not available.");
  expect(screen.queryByRole("article", { name: calendarTask.work })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add task" })).toBeNull();
});

test("a one-click completion exposes Add details and Undo against the same entry", async () => {
  let completed = false;
  let recorded = {
    ...entry,
    work: calendarTask.work,
    part: calendarTask.part,
    task_id: calendarTask.id,
    performed_on: mockToday,
  };
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/atlas/maintenance-tasks/desiccant/complete" && init.method === "POST") {
      completed = true;
      return Response.json(recorded.id, { status: 201 });
    }
    if (url === "/api/printers/atlas/maintenance/cleaned" && init.method === "DELETE") {
      completed = false;
      return new Response(null, { status: 204 });
    }
    if (url === "/api/printers/atlas/maintenance/cleaned" && init.method === "PUT") {
      expect(JSON.parse(String(init.body))).toEqual({
        work: calendarTask.work,
        part: "AMS 2",
        performed_on: "2024-02-28",
        note: "Replaced desiccant",
      });
      recorded = { ...recorded, performed_on: "2024-02-28", note: "Replaced desiccant" };
      return new Response(null, { status: 204 });
    }
    return completed
      ? answer([recorded], [{ ...calendarTask, last_done_on: mockToday, due_on: "2024-04-01", is_due: false }])
      : answer([], [calendarTask]);
  });
  const due = within(await screen.findByRole("region", { name: "Due" }));
  const task = within(due.getByRole("article", { name: calendarTask.work }));
  expect(task.queryByRole("button", { name: "Edit task: Check desiccant · AMS 2" })).toBeNull();
  fireEvent.click(task.getByRole("button", { name: "Mark done" }));
  fireEvent.click(await screen.findByRole("button", { name: "Add details" }));
  const details = within(await screen.findByRole("form", { name: "Add details" }));
  expect(details.getByLabelText<HTMLInputElement>("Date").value).toBe(mockToday);
  fireEvent.input(details.getByLabelText("Date"), { target: { value: "2024-02-28" } });
  fireEvent.input(details.getByLabelText("Note (optional)"), { target: { value: "Replaced desiccant" } });
  fireEvent.click(details.getByRole("button", { name: "Save changes" }));
  await screen.findByText("Replaced desiccant");
  fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
  expect(
    await within(await screen.findByRole("region", { name: "Due" })).findByRole("button", { name: "Mark done" }),
  ).not.toBeNull();
});

test("an access change during correction hides the old history rather than resending the edit", async () => {
  let writes = 0;
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance") return answer([entry]);
    if (url === "/api/printers/atlas/maintenance/cleaned" && init.method === "PUT") {
      writes += 1;
      expect(JSON.parse(String(init.body)).note).toBe("Changed gasket");
      return new Response(null, { status: 409 });
    }
    return new Response(null, { status: 404 });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  const form = within(await screen.findByRole("form", { name: "Correct entry" }));
  fireEvent.input(form.getByLabelText("Note (optional)"), { target: { value: "Changed gasket" } });
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("maintenance_access_changed");
  expect(screen.queryByRole("form")).toBeNull();
  expect(screen.queryByRole("article", { name: entry.work })).toBeNull();
  expect(writes).toBe(1);
});

test("entry removal can be canceled and retried without losing the edit draft", async () => {
  let entries: readonly Entry[] = [entry];
  let refuse = true;
  const { screen } = mount((url, init) => {
    if (url === "/api/printers/maintenance") return answer(entries);
    if (url === "/api/printers/atlas/maintenance/cleaned" && init.method === "DELETE") {
      if (refuse) return new Response(null, { status: 500 });
      entries = [];
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  const edit = within(await screen.findByRole("form", { name: "Correct entry" }));
  fireEvent.input(edit.getByLabelText("Note (optional)"), { target: { value: "Unsaved note" } });
  fireEvent.click(edit.getByRole("button", { name: "Remove entry" }));
  let confirm = within(await screen.findByRole("region", { name: "Remove entry" }));
  fireEvent.click(confirm.getByRole("button", { name: "Cancel" }));
  const restored = within(await screen.findByRole("form", { name: "Correct entry" }));
  expect(restored.getByLabelText<HTMLTextAreaElement>("Note (optional)").value).toBe("Unsaved note");
  fireEvent.click(restored.getByRole("button", { name: "Remove entry" }));
  confirm = within(await screen.findByRole("region", { name: "Remove entry" }));
  fireEvent.click(confirm.getByRole("button", { name: "Remove entry" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("failed");
  refuse = false;
  fireEvent.click(confirm.getByRole("button", { name: "Remove entry" }));
  await waitFor(() => expect(screen.queryByRole("article", { name: entry.work })).toBeNull());
  expect((await screen.findByRole("status")).getAttribute("data-result")).toBe("empty-log");
});

test("a replacement session closes the editor without showing the earlier profile's entries", async () => {
  const { screen, runtime } = mount(() => answer([entry]));
  fireEvent.click(await screen.findByRole("button", { name: "Correct" }));
  await screen.findByRole("form", { name: "Correct entry" });
  runtime.setSession(null);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("no_access");
  expect(screen.queryByRole("form")).toBeNull();
  expect(screen.queryByRole("article", { name: entry.work })).toBeNull();
});

test("leaving Maintenance does not try to focus its detached history heading", async () => {
  const { node, screen } = mount(() => answer([entry]));
  const heading = await screen.findByRole("heading", { name: "Recently done" });
  let focused = false;
  heading.focus = () => {
    focused = true;
  };
  node.remove();
  await node.updateComplete;
  expect(focused).toBe(false);
});
