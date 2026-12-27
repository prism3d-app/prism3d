import { afterEach, expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { record } from "../../sign-in/session";
import type { RetentionRule } from "../retention";
import {
  alert,
  cleanup,
  click,
  device,
  empty,
  enter,
  get,
  open,
  post,
  preview,
  select,
  series,
  shared,
  state,
} from "./fixture";

afterEach(cleanup);

const target = { profile: "bench" };
const pre_event = { seconds: 120, max_records: 31 };
const raw = { tiers: [], retain_seconds: null };
const graph = {
  tiers: [
    { after_seconds: 0, bucket_seconds: 7 },
    { after_seconds: 901, bucket_seconds: 61 },
  ],
  retain_seconds: 7201,
};
const workshop: RetentionRule = { target: "workshop", graph: raw, pre_event };
const retired = { target: { device: { ...device, generation: "old" } }, pre_event };
const reading = { target: { series }, graph };

function withRules(...retention: RetentionRule[]) {
  return { ...shared, edit: { ...shared.edit, retention } };
}

function field(name: string) {
  return screen.getByRole<HTMLInputElement>("textbox", { name });
}

function button(name: string) {
  return screen.getByRole<HTMLButtonElement>("button", { name });
}

async function invalid(label: string, value: string, code: string, review = "Review") {
  await screen.findByRole("textbox", { name: label });
  enter(label, value);
  await click(review);
  await alert(code);
  expect(field(label).getAttribute("aria-invalid")).toBe("true");
  expect(field(label).getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
}

test("editing a later tier keeps exact seconds, the buffer and inactive overrides without changing sampling", async () => {
  const data = withRules(workshop, retired, { target, graph, pre_event }, reading);
  const { api, previews, saves } = open(data);
  await select("Bench", "Graph history");
  expect(button("Review").disabled).toBe(true);
  expect(button("Hours, minutes and days").disabled).toBe(true);
  expect(field("Keep captured detail (seconds)").value).toBe("0");
  expect(field("Tier 2 starts after (seconds)").value).toBe("901");
  expect(field("Keep graph history (seconds)").value).toBe("7201");
  enter("Tier 2 interval (seconds)", "63");
  await click("Review");
  await screen.findByRole("group", { name: "Graph history" });
  const updated = {
    ...graph,
    tiers: [
      { after_seconds: 0, bucket_seconds: 7 },
      { after_seconds: 901, bucket_seconds: 63 },
    ],
  };
  const edit = { ...shared.edit, retention: [workshop, retired, { target, graph: updated, pre_event }, reading] };
  expect(previews()).toEqual([edit]);
  expect(saves()).toEqual([]);
  await click("Cancel");
  expect(field("Tier 2 interval (seconds)").value).toBe("63");
  api.route(get, { body: { ...data, edit: { ...edit, revision: "v2" } } });
  await select("Review", "Apply change");
  await state("saved");
  expect(saves()).toEqual([edit]);
});

test("a new profile can explicitly keep captured resolution without expiry even when workshop bounds are unset", async () => {
  const { previews } = open();
  await select("Diagnostics", "Graph history");
  await alert("name");
  enter("Profile name", "  Desk ");
  await click("Graph history");
  expect(button("Review").disabled).toBe(true);
  await select("Custom", "Captured resolution", "No scheduled expiry", "Review");
  await screen.findByRole("button", { name: "Apply change" });
  const edit = previews()[0];
  if (!record(edit) || !Array.isArray(edit["profiles"])) throw new Error("Missing profile");
  const id: unknown = edit["profiles"][0].id;
  if (typeof id !== "string") throw new Error("Missing profile ID");
  expect(edit).toEqual({
    ...empty.edit,
    profiles: [{ id, name: "Desk", schedule: [{ phase: "print", purpose: "history", sampling: "full" }] }],
    retention: [{ target: { profile: id }, graph: raw }],
  });
});

test("graph ages, widths and expiry use exact units, strict ordering and the owner's limits", async () => {
  const retention_options = { ...empty.retention_options, max_tiers: 2, max_graph_seconds: 172800 };
  const { previews, element } = open({ ...empty, retention_options });
  await select("Workshop defaults", "Graph history", "Custom");
  const age = "Keep captured detail (hours)";
  const width = "Older interval (minutes)";
  const expiry = "Keep graph history (days)";
  await invalid(age, "", "age");
  await invalid(age, "-1", "age");
  await invalid(age, "49", "age");
  enter(age, "1");
  await invalid(width, "0", "interval");
  await invalid(width, "1.5", "interval");
  await invalid(width, "2881", "interval");
  enter(width, "2");
  await invalid(expiry, "0", "expiry");
  await invalid(expiry, "3", "expiry");
  enter(expiry, "2");
  await click("Add tier");
  expect(button("Add tier").disabled).toBe(true);
  const second = "Tier 2 starts after (hours)";
  const interval = "Tier 2 interval (minutes)";
  await invalid(second, "1", "tier-age");
  enter(second, "48");
  await invalid(interval, "2", "tier-interval");
  enter(interval, "3");
  await invalid(expiry, "2", "expiry");
  expect(previews()).toEqual([]);
  enter(second, "47");
  await element.updateComplete;
  await click("Seconds");
  expect(field("Tier 2 starts after (seconds)").value).toBe("169200");
  expect(field("Tier 2 interval (seconds)").value).toBe("180");
  expect(field("Keep graph history (seconds)").value).toBe("172800");
  await select("Hours, minutes and days", "Review");
  await screen.findByRole("button", { name: "Apply change" });
  const tiers = [
    { after_seconds: 3600, bucket_seconds: 120 },
    { after_seconds: 169200, bucket_seconds: 180 },
  ];
  expect(previews()).toEqual([
    { ...empty.edit, retention: [{ target: "workshop", graph: { tiers, retain_seconds: 172800 } }] },
  ]);
});

test("removing a tier retains expiry, turning expiry off retains tiers, and inheritance removes only graph settings", async () => {
  const { previews } = open(withRules(workshop, { target, graph, pre_event }));
  await select("Bench", "Graph history", "Remove tier 1", "Review");
  await select("Cancel", "No scheduled expiry", "Review");
  await select("Cancel", "Inherit", "Review");
  await screen.findByRole("button", { name: "Apply change" });
  const tiers = [{ after_seconds: 901, bucket_seconds: 61 }];
  expect(previews()).toEqual([
    { ...shared.edit, retention: [workshop, { target, graph: { tiers, retain_seconds: 7201 }, pre_event }] },
    { ...shared.edit, retention: [workshop, { target, graph: { tiers, retain_seconds: null }, pre_event }] },
    { ...shared.edit, retention: [workshop, { target, pre_event }] },
  ]);
});

test("inheriting the final explicit buffer removes the rule, including at workshop scope", async () => {
  const { previews } = open(withRules({ target: "workshop", pre_event }, { target, pre_event }));
  await select("Workshop defaults", "Before an event", "Use release defaults", "Review buffer");
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews()).toEqual([{ ...shared.edit, retention: [{ target, pre_event }] }]);
});

test("the buffer uses the profile's draft sampling for its summary, but edits only the two bounds", async () => {
  const edit = {
    ...shared.edit,
    workshop: [{ phase: "print", purpose: "pre_event", sampling: { interval_seconds: 7 } }],
    retention: [workshop, { target, graph }, reading],
  };
  const { previews, api } = open({ ...shared, edit });
  await select("Bench", "Idle", "Pre-event", "On change", "Keep change", "Back", "Before an event", "Custom");
  expect(screen.getByRole("group", { name: "Idle" }).dataset["sampling"]).toBe("on_change");
  expect(screen.getByRole("group", { name: "Printing" }).dataset["sampling"]).toBe("7");
  expect(field("Time before event (minutes)").value).toBe("2");
  await click("Seconds");
  expect(field("Time before event (seconds)").value).toBe("120");
  enter("Time before event (seconds)", "23");
  api.route(post, { status: 422, body: { code: "invalid_capture_settings" } });
  await click("Review buffer");
  await alert("invalid");
  expect(field("Time before event (seconds)").value).toBe("23");
  api.route(post, { body: preview });
  await click("Review buffer");
  await screen.findByRole("group", { name: "Before an event" });
  const schedule = [
    { phase: "idle", purpose: "archive", sampling: "off" },
    { phase: "idle", purpose: "pre_event", sampling: "on_change" },
  ];
  expect(previews()[1]).toEqual({
    ...edit,
    profiles: [{ ...edit.profiles[0], schedule }, edit.profiles[1]],
    retention: [workshop, { target, graph, pre_event: { seconds: 23, max_records: 31 } }, reading],
  });
  await select("Cancel", "Cancel", "Before an event");
  expect(button("Review buffer").disabled).toBe(true);
  await select("Cancel", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews()[2]).toEqual({ ...edit, profiles: [{ ...edit.profiles[0], schedule }, edit.profiles[1]] });
});

test("a blank buffer never adopts the recorder ceilings and requires two positive integers within them", async () => {
  const retention_options = { ...empty.retention_options, max_pre_event_seconds: 120, max_records: 3 };
  const { previews } = open({ ...empty, retention_options });
  await select("Workshop defaults", "Before an event", "Custom");
  const time = "Time before event (minutes)";
  const records = "Maximum readings per series";
  expect(field(time).value).toBe("");
  expect(field(records).value).toBe("");
  for (const value of ["0", "1.5", "3"]) await invalid(time, value, "window", "Review buffer");
  enter(time, "2");
  for (const value of ["", "0", "1e0", "4"]) await invalid(records, value, "records", "Review buffer");
  expect(previews()).toEqual([]);
  enter(records, "3");
  await select("Seconds", "Minutes", "Review buffer");
  await screen.findByRole("button", { name: "Apply change" });
  expect(previews()).toEqual([
    { ...empty.edit, retention: [{ target: "workshop", pre_event: { seconds: 120, max_records: 3 } }] },
  ]);
});

test.each([
  { purpose: "history", absent: "Before an event", present: "Graph history" },
  { purpose: "pre_event", absent: "Graph history", present: "Before an event" },
])("a product with only $purpose never exposes the other editor", async ({ purpose, absent, present }) => {
  open({ ...empty, purposes: [purpose], presets: [] });
  await click("Workshop defaults");
  expect(screen.queryByRole("button", { name: absent })).toBeNull();
  expect(button(present).disabled).toBe(false);
});

test.each([
  { retention_options: undefined },
  { retention_options: { ...empty.retention_options, max_records: 0 } },
  { retention_options: { ...empty.retention_options, max_pre_event_seconds: 0.5 } },
  { retention_options: { ...empty.retention_options, max_graph_seconds: 4294967296 } },
  { retention_options: { ...empty.retention_options, max_tiers: null } },
  { retention_options: { ...empty.retention_options, max_tiers: 1 } },
  { retention_options: { ...empty.retention_options, max_pre_event_seconds: 119 } },
  { edit: { ...shared.edit, retention: [{ target }] } },
  { edit: { ...shared.edit, retention: [{ target, pre_event: null }] } },
  { edit: { ...shared.edit, retention: [{ target: { ...target, series }, graph }] } },
  { edit: { ...shared.edit, retention: [{ target, graph: { tiers: [] } }] } },
  { edit: { ...shared.edit, retention: [{ target, graph: { ...graph, retain_seconds: 1.5 } }] } },
  { edit: { ...shared.edit, retention: [{ target, graph: { ...graph, retain_seconds: 901 } }] } },
  { edit: { ...shared.edit, retention: [{ target: { profile: "missing" }, graph }] } },
  { edit: { ...shared.edit, retention: [retired, retired] } },
])("a malformed or ambiguous retention document blocks editing until a valid read", async (partial) => {
  const { api } = open({ ...withRules(workshop, reading), ...partial });
  await alert("unavailable");
  expect(screen.queryByRole("button", { name: "Bench" })).toBeNull();
  api.route(get, { body: withRules(workshop, reading) });
  await select("Try again", "Bench", "Graph history", "Custom");
  expect(button("Captured resolution").getAttribute("aria-pressed")).toBe("true");
});
