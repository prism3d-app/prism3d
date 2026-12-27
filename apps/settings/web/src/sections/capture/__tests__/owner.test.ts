import { afterEach, expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import {
  alert,
  binding,
  channel,
  cleanup,
  click,
  enter,
  get,
  open,
  post,
  preview,
  select,
  series,
  shared,
} from "./fixture";

afterEach(cleanup);

test.each([
  { ...shared, channels: [{ ...channel, series: { ...series, device: { device: "d", source: "s" } } }] },
  { ...shared, channels: [{ ...channel, bindings: [{ ...binding, revision: "" }] }] },
  { ...shared, channels: [channel, channel] },
  { ...shared, channels: [{ ...channel, rules: [{ ...channel.rules[0], required: { interval_seconds: -1 } }] }] },
  { ...shared, edit: { ...shared.edit, assignments: [{ profile: "bench" }] } },
  { ...shared, edit: { ...shared.edit, retention: undefined } },
  { ...shared, edit: { ...shared.edit, series: [{ series, schedule: [{}] }] } },
])("an incomplete registration or override blocks editing until a good read", async (data) => {
  const { api } = open(data);
  await alert("unavailable");
  expect(screen.queryByRole("button", { name: "Bench" })).toBeNull();
  api.route(get, { body: shared });
  await select("Try again", "Bench");
  expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Bench");
});

test("an incomplete impact never authorizes saving a draft", async () => {
  const { api, saves } = open(shared);
  await click("Bench");
  enter("Profile name", "Revised");
  const change = {
    phase: "print",
    purpose: "detector",
    before: { sampling: "off", origin: "workshop" },
    after: { sampling: "full", origin: { profile: "bench" } },
    rules: [{ rule: "one", binding, before: "disabled", after: "unknown" }],
  };
  const impacts = [{ series, bindings: [binding], changes: [change] }];
  const archives = { before: [], after: [], assigned_before: [], assigned_after: [{ place: "", machine: "d" }] };
  for (const invalid of [{ impacts }, { preserved: [{}] }, { archives }]) {
    api.route(post, { body: { ...preview, ...invalid } });
    await click("Review changes");
    await alert("failed");
    expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  }
  expect(saves()).toEqual([]);
});

const extra = { ...binding, resource: { machine: "dryer" }, revision: "b" };
const registered = { ...shared, channels: [{ ...channel, bindings: [binding, extra] }] };
const difference = {
  phase: "print",
  purpose: "history",
  rules: [],
  before: { sampling: "off", origin: "workshop" },
  after: { sampling: "full", origin: { profile: "bench" } },
};

test.each([
  [extra, extra],
  [binding],
  [binding, { ...extra, revision: "new" }],
  [binding, { ...extra, resource: { place: "dryer" } }],
  [binding, { ...extra, until: "2026-02-01T00:00:00Z" }],
])("a mismatched binding set invalidates the draft, even with matching settings revision", async (...bindings) => {
  const { api, saves } = open(registered);
  api.route(post, { body: { ...preview, impacts: [{ series, bindings, changes: [difference] }] } });
  await select("Bench", "Printing", "Graph history", "Every received reading", "Keep change", "Back", "Review changes");
  await alert("conflict");
  expect(screen.queryByRole("button", { name: "Apply change" })).toBeNull();
  expect(saves()).toEqual([]);
});

test("a sparse preview with reordered bindings is safe to review", async () => {
  const { api, saves } = open({
    ...registered,
    channels: [...registered.channels, { ...channel, series: { ...series, channel: "other" } }],
  });
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [extra, binding], changes: [difference] }] } });
  await select("Bench", "Printing", "Graph history", "Every received reading", "Keep change", "Back", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  expect(screen.getByRole("status").dataset["channels"]).toBe("1");
  expect(saves()).toEqual([]);
});
