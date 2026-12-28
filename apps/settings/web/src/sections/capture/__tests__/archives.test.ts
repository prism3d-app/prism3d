import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { alert, cleanup, click, empty, enter, get, open, post, preview, put, select, state } from "./fixture";

afterEach(cleanup);

const target = { machine: "atlas" };
const place = { place: "box" };
const policy = { id: "primary", revision: "v1", approval: "approved" };
const choice = { name: "Workshop archive", policy };
const printer = {
  source: "printer",
  generation: "installed",
  device: "primary",
  channel: "part",
  capability: "fan_speed",
  revision: "now",
};
const heater = { ...printer, capability: "temperature", channel: "bed" };
const meter = { ...printer, source: "meter", capability: "power" };
const options = {
  max_channels: 1,
  max_records: 42,
  max_retention_days: 9,
  policies: [choice],
  channels: [
    { target, channel: printer },
    { target, channel: heater },
  ],
};
const edit = {
  ...empty.edit,
  profiles: [{ id: "lab", name: "Lab", schedule: [{ phase: "print", purpose: "archive", sampling: "full" }] }],
  retention: [{ target: "workshop", graph: { tiers: [], retain_seconds: null } }],
};
const rule = {
  profile: "lab",
  target,
  channels: [printer],
  outcomes: ["failed"],
  policy,
  retention_days: 9,
  max_records: 42,
};
const data = { ...empty, edit, archive_options: options };
const configured = { ...data, edit: { ...edit, archives: [rule] } };
const archivePreview = (before: unknown[], after: unknown[]) => ({
  ...preview,
  archives: { before, after, assigned_before: [], assigned_after: [] },
});
const start = () => select("Lab", "Session archives");
const box = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });

test("a reviewed printer rule saves only the selected readings, outcomes and exact approval", async () => {
  const { api, element, previews, saves } = open(data);
  api.route(post, { body: archivePreview([], [rule]) });
  await start();
  await click("Print outcomes");
  fireEvent.click(box("Failed"));
  await select("Keep outcomes", "Selected readings");
  fireEvent.click(
    box("fan speed · Channel part · Device primary · Source printer · Generation installed · Binding now"),
  );
  await select("Keep readings", "Storage policy", choice.name);
  enter("Keep archives (days)", "9");
  await element.updateComplete;
  enter("Maximum readings per session", "42");
  await click("Review limits");
  const apply = await screen.findByRole("button", { name: "Apply change" });
  const expected = { ...edit, archives: [rule] };
  expect(previews()).toEqual([expected]);
  expect(saves()).toEqual([]);
  const summary = screen.getByRole("group", { name: "New archive rule" });
  expect(summary.dataset["records"]).toBe("42");
  expect(document.querySelector("[data-assignment]")?.getAttribute("data-assignment")).toBe("dormant");
  fireEvent.click(apply);
  await state("saved");
  expect(saves()).toEqual([expected]);
  fireEvent.keyDown(screen.getByRole("button", { name: "Lab" }), { key: "Escape" });
  await element.updateComplete;
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
});

test("Escape discards only the current panel and returns to its trigger", async () => {
  const { element, previews } = open(configured);
  await click("New profile");
  enter("Profile name", "Discard");
  fireEvent.keyDown(screen.getByLabelText("Profile name"), { key: "Escape" });
  await element.updateComplete;
  const add = screen.getByRole("button", { name: "New profile" });
  expect(document.activeElement === add).toBe(true);
  fireEvent.keyDown(add, { key: "Escape" });
  await click("Lab");
  enter("Profile name", "Renamed");
  await click("Session archives");
  enter("Keep archives (days)", "2");
  await click("Cancel");
  expect(document.activeElement === screen.getByRole("button", { name: "Session archives" })).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Profile name" }).value).toBe("Renamed");
  await click("Session archives");
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Keep archives (days)" }).value).toBe("9");
  expect(previews()).toEqual([]);
});

test.each([
  { ...empty, edit },
  { ...data, purposes: ["history"] },
])("no archive control without a catalog and archive input", async (body) => {
  open(body);
  await click("Lab");
  expect(screen.queryByRole("button", { name: "Session archives" })).toBeNull();
});

test("workshop defaults cannot create profile rules; a new profile needs a valid name", async () => {
  open(data);
  await click("Workshop defaults");
  expect(screen.queryByRole("button", { name: "Session archives" })).toBeNull();
  await select("Cancel", "New profile");
  enter("Profile name", "Trial");
  await click("Diagnostics");
  enter("Profile name", "   ");
  await click("Session archives");
  await alert("name");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Profile name" }));
});

test("drying limits exclude failed prints and foreign channels and preserve an unrelated printer", async () => {
  const drying = { ...rule, target: place, channels: [meter], outcomes: ["interrupted"], retention_days: null };
  const { api, element, saves } = open({
    ...configured,
    archive_options: {
      ...options,
      channels: [...options.channels, { target: place, channel: meter }, { target: place, channel: heater }],
    },
  });
  api.route(post, {
    body: {
      ...preview,
      archives: {
        before: [rule],
        after: [rule, drying],
        assigned_before: [],
        assigned_after: [place],
      },
    },
  });
  await start();
  await select("Place box", "Drying outcomes");
  expect(screen.queryByRole("checkbox", { name: "Failed" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Keep outcomes" }).disabled).toBe(true);
  fireEvent.click(box("Interrupted"));
  await select("Keep outcomes", "Selected readings");
  expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  fireEvent.click(screen.getByRole("checkbox"));
  await select("Keep readings", "Storage policy", choice.name);
  fireEvent.click(box("No automatic expiry"));
  await element.updateComplete;
  expect(screen.queryByLabelText("Keep archives (days)")).toBeNull();
  enter("Maximum readings per session", "42");
  await click("Review limits");
  const list = await screen.findByRole("group", { name: "Archive assignments" });
  expect(within(list).getByRole("listitem").dataset["assigned"]).toBe("true");
  await click("Apply change");
  await state("saved");
  expect(saves()).toEqual([{ ...edit, archives: [rule, drying] }]);
});

test("a target configured by another profile cannot be silently transferred", async () => {
  open({
    ...configured,
    edit: { ...configured.edit, profiles: [...edit.profiles, { name: "Other", id: "other", schedule: [] }] },
  });
  await select("Other", "Session archives");
  await state("no-targets");
  expect(screen.queryByRole("button", { name: "Machine atlas" })).toBeNull();
  await click("Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Session archives" }));
});

test("cancel a picker, a target and a review without changing the profile or saving", async () => {
  const { api, saves } = open({
    ...configured,
    archive_options: {
      ...options,
      channels: [...options.channels, { target: place, channel: meter }],
    },
  });
  api.route(post, { body: archivePreview([rule], []) });
  await start();
  await select("Machine atlas", "Print outcomes");
  fireEvent.click(box("Successful"));
  await click("Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Print outcomes" }));
  await click("Print outcomes");
  expect(box("Successful").checked).toBe(false);
  await click("Cancel");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review limits" }).disabled).toBe(true);
  await click("Turn off archives");
  const apply = await screen.findByRole("button", { name: "Apply change" });
  fireEvent.keyDown(apply, { key: "Escape" });
  const off = await screen.findByRole("button", { name: "Turn off archives" });
  expect(document.activeElement === off).toBe(true);
  await click("Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Machine atlas" }));
  expect(saves()).toEqual([]);
});

test("removing the last archive sends an explicit empty list without turning off independent sampling", async () => {
  const { api, saves } = open(configured);
  api.route(post, { body: archivePreview([rule], []) });
  await start();
  await select("Turn off archives", "Apply change");
  await state("saved");
  expect(saves()).toEqual([{ ...edit, archives: [] }]);
});

test("invalid archive fields focus the first error and enforce the owner's actual bounds", async () => {
  const { previews } = open(data);
  await start();
  await click("Review limits");
  await alert("outcomes");
  await click("Print outcomes");
  fireEvent.click(box("Successful"));
  await select("Keep outcomes", "Review limits");
  await alert("channels");
  await click("Selected readings");
  fireEvent.click(
    box("temperature · Channel bed · Device primary · Source printer · Generation installed · Binding now"),
  );
  await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>("checkbox")[0]?.disabled).toBe(true));
  await select("Keep readings", "Review limits");
  await alert("policy");
  await select("Storage policy", choice.name);
  for (const value of ["0", "10", "1.5"]) {
    enter("Keep archives (days)", value);
    await click("Review limits");
    await alert("days");
    expect(document.activeElement).toBe(screen.getByLabelText("Keep archives (days)"));
  }
  enter("Keep archives (days)", "1");
  await click("Review limits");
  for (const value of ["0", "43", "1e1"]) {
    enter("Maximum readings per session", value);
    await click("Review limits");
    await alert("count");
    expect(document.activeElement).toBe(screen.getByLabelText("Maximum readings per session"));
  }
  expect(previews()).toEqual([]);
});

test("a retired binding is never replaced with a reading of the same name", async () => {
  const { previews } = open({
    ...configured,
    archive_options: {
      ...options,
      channels: [{ target, channel: { ...printer, revision: "new" } }],
    },
  });
  await start();
  await click("Review limits");
  await alert("channels");
  await click("Selected readings");
  await alert("binding");
  const old = screen.getByRole("checkbox", { checked: true });
  expect(screen.getByRole<HTMLInputElement>("checkbox", { checked: false }).disabled).toBe(true);
  fireEvent.click(old);
  await waitFor(() => expect(screen.getAllByRole("checkbox")).toHaveLength(1));
  fireEvent.click(screen.getByRole("checkbox"));
  await select("Keep readings", "Review limits");
  await alert("conflict");
  expect(previews()).toEqual([{ ...edit, archives: [{ ...rule, channels: [{ ...printer, revision: "new" }] }] }]);
});

test("removing a retired reading keeps the next selected reading checked through preview and save", async () => {
  const previous = { ...rule, channels: [{ ...heater, revision: "retired" }, printer] };
  const { api, element, previews, saves } = open({
    ...data,
    edit: { ...edit, archives: [previous] },
    archive_options: { ...options, max_channels: 2 },
  });
  api.route(post, { body: archivePreview([previous], [rule]) });
  await start();
  await click("Selected readings");
  const fan = "fan speed · Channel part · Device primary · Source printer · Generation installed · Binding now";
  expect(box(fan).checked).toBe(true);
  fireEvent.click(
    box(
      "temperature · Channel bed · Device primary · Source printer · Generation installed · Binding retired · Unavailable",
    ),
  );
  await element.updateComplete;
  expect(screen.queryByRole("alert")).toBeNull();
  expect(box(fan).checked).toBe(true);
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(1);
  await select("Keep readings", "Review limits", "Apply change");
  await state("saved");
  const expected = { ...edit, archives: [rule] };
  expect(previews()).toEqual([expected]);
  expect(saves()).toEqual([expected]);
});

test("a missing catalog choice can be cleared, never replaced without a decision", async () => {
  const { saves } = open({ ...configured, archive_options: { ...options, policies: [] } });
  await start();
  await alert("policy");
  await click("Storage policy");
  await alert("no-policies");
  await click("Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Storage policy" }));
  expect(saves()).toEqual([]);
});

test("two withdrawals require separate decisions in one reviewed save, leaving approved targets intact", async () => {
  const drying = { ...rule, target: place, channels: [meter], outcomes: ["succeeded"] };
  const fresh = { ...choice, policy: { ...policy, revision: "new" } };
  const valid = { ...rule, target: { machine: "bench" }, policy: fresh.policy };
  const archives = [rule, drying, valid];
  const { api, previews, saves } = open({
    ...configured,
    edit: { ...edit, archives },
    archive_options: {
      ...options,
      policies: [fresh],
      channels: [...options.channels, { target: place, channel: meter }],
    },
  });
  const after = [{ ...rule, policy: fresh.policy }, valid];
  api.route(post, { body: archivePreview(archives, after) });
  await start();
  await select("Machine atlas", "Storage policy", fresh.name, "Review limits");
  await alert("unresolved");
  expect(previews()).toEqual([]);
  const repair = within(screen.getByRole("group", { name: "Place box" }));
  fireEvent.click(repair.getByRole("button", { name: fresh.name }));
  await waitFor(() =>
    expect(repair.getByRole("button", { name: fresh.name }).getAttribute("aria-pressed")).toBe("true"),
  );
  fireEvent.click(repair.getByRole("button", { name: "Turn off" }));
  await click("Review limits");
  await screen.findByRole("button", { name: "Apply change" });
  expect(screen.getByRole("group", { name: "Place box" }).dataset["change"]).toBe("off");
  expect(saves()).toEqual([]);
  await click("Apply change");
  await state("saved");
  expect(saves()).toEqual([{ ...edit, archives: after }]);
});

test("inline Help targets the Capture article and leaves unsaved archive choices intact", async () => {
  const { element, saves } = open(configured);
  let entry: unknown;
  element.addEventListener("learn-more", (event) => {
    if (event instanceof CustomEvent) entry = event.detail;
  });
  await start();
  enter("Maximum readings per session", "17");
  await click("Learn more");
  expect(entry).toBe("settings.capture");
  expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Maximum readings per session" }).value).toBe("17");
  expect(saves()).toEqual([]);
});

test("a changed binding in the returned archive review blocks Apply even at the same revision", async () => {
  const { api, saves, element } = open(configured);
  api.route(post, {
    body: archivePreview([rule], [{ ...rule, max_records: 23, channels: [{ ...printer, revision: "replaced" }] }]),
  });
  await start();
  enter("Maximum readings per session", "23");
  await click("Review limits");
  await alert("conflict");
  fireEvent.keyDown(screen.getByRole("alert"), { key: "Escape" });
  await element.updateComplete;
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  expect(saves()).toEqual([]);
});

test.each([post, put])("a withdrawn policy on %s requires a fresh read, selection and preview", async (stage) => {
  const next = { ...policy, approval: "fresh" };
  const { api, previews, saves } = open(configured);
  api.route(stage, { status: 409, body: { code: "archive_policy_unavailable" } });
  await start();
  enter("Maximum readings per session", "15");
  const changed = { ...rule, max_records: 15 };
  if (stage === put) api.route(post, { body: archivePreview([rule], [changed]) });
  await click("Review limits");
  if (stage === put) await click("Apply change");
  await alert("policy");
  fireEvent.keyDown(screen.getByRole("alert"), { key: "Escape" });
  await alert("policy");
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  api.route(get, { body: { ...configured, archive_options: { ...options, policies: [{ ...choice, policy: next }] } } });
  await click("Reload");
  await start();
  await alert("policy");
  const updated = { ...rule, policy: next };
  api.route(post, { body: archivePreview([rule], [updated]) });
  api.route(put, { body: { revision: "v2" } });
  await select("Storage policy", choice.name, "Review limits", "Apply change");
  await state("saved");
  const replacement = { ...edit, archives: [updated] };
  expect(previews()).toEqual([{ ...edit, archives: [changed] }, replacement]);
  expect(saves().at(-1)).toEqual(replacement);
});

test("loss of access while reviewing archives removes the private draft", async () => {
  const { api, saves } = open(configured);
  api.route(post, { status: 403 });
  await start();
  enter("Maximum readings per session", "2");
  await click("Review limits");
  await alert("denied");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(saves()).toEqual([]);
});

test.each([
  { ...options, max_records: 0 },
  { ...options, channels: [{ target, channel: { ...printer, revision: "" } }] },
  { ...options, policies: [{ name: "Broken", policy: { ...policy, approval: null } }] },
])("malformed archive choices cannot authorize a save", async (archive_options) => {
  open({ ...data, archive_options });
  await alert("unavailable");
});

test.each([
  { ...rule, retention_days: undefined },
  { ...rule, outcomes: ["failed", "failed"] },
  { ...rule, target: place, channels: [meter] },
  { ...rule, channels: [meter] },
])("invalid stored rules cannot be silently normalized into an editable document", async (invalid) => {
  const { saves } = open({ ...data, edit: { ...edit, archives: [invalid] } });
  await alert("unavailable");
  expect(saves()).toEqual([]);
});
