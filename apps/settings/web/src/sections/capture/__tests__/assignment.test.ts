import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import {
  alert,
  binding,
  channel,
  cleanup,
  click,
  device,
  empty,
  get,
  open,
  post,
  preview,
  put,
  select,
  series,
  state,
} from "./fixture";

afterEach(cleanup);

const profile = { id: "bench", name: "Bench", schedule: [{ phase: "print", purpose: "history", sampling: "full" }] };
const off = { phase: "print", purpose: "history", sampling: "off" };
const fleet = Array.from({ length: 20 }, (_, index) => {
  const printer = { ...device, device: `printer-${index}` };
  const reading = { ...series, capability: "temperature", device: printer };
  const machine = { ...binding, resource: { machine: `machine-${index}` } };
  return {
    ...channel,
    series: reading,
    bindings: [machine],
    rules: [],
    effective: [{ ...off, origin: index === 19 ? "device" : "workshop" }],
  };
});
const last = fleet[19];
if (!last) throw new Error("Missing test printer");
const edit = {
  ...empty.edit,
  profiles: [profile],
  devices: [{ device: last.series.device, schedule: [off] }],
  series: [{ series: last.series, schedule: [{ ...off, phase: "pause" }] }],
  archives: [
    {
      profile: "bench",
      target: { machine: "machine-0" },
      policy: { id: "p", revision: "kept", approval: "a" },
      channels: [{ ...device, device: "printer-0", revision: "a", channel: "channel", capability: "temperature" }],
      max_records: 100,
      retention_days: null,
      outcomes: ["failed"],
    },
  ],
  retention: [
    {
      target: { profile: "bench" },
      graph: { tiers: [{ after_seconds: 60, bucket_seconds: 10 }], retain_seconds: 3600 },
      pre_event: { seconds: 30, max_records: 100 },
    },
  ],
  future: { unknown: 42 },
};
const assigned = { ...edit, assignments: fleet.map(({ series }) => ({ device: series.device, profile: "bench" })) };
const change = {
  phase: "print",
  purpose: "history",
  rules: [],
  before: { sampling: "off", origin: "workshop" },
  after: { sampling: "full", origin: { profile: "bench" } },
};
const impact = {
  ...preview,
  impacts: fleet.slice(0, 19).map(({ series, bindings }) => ({ series, bindings, changes: [change] })),
  preserved: [{ ...off, series: last.series, origin: "device" }],
  archives: {
    before: edit.archives,
    after: edit.archives,
    assigned_before: [],
    assigned_after: [{ machine: "machine-0" }],
  },
};
const data = { ...empty, edit, channels: fleet };

test("assign 20 printers together: 19 change and one explicit Off survives the complete replacement", async () => {
  const { api, previews, saves } = open(data);
  api.route(post, { body: impact });
  await select("Assign Bench", "Select all", "Review 20 devices");
  await screen.findByRole("button", { name: "Apply together" });
  expect(previews()).toEqual([assigned]);
  expect(saves()).toEqual([]);
  const summary = screen.getByRole("status");
  expect(summary.dataset["channels"]).toBe("19");
  expect(summary.dataset["devices"]).toBe("19");
  expect(summary.dataset["preserved"]).toBe("1");
  const kept = screen.getByRole("group", { name: "Preserved overrides" });
  expect(within(kept).getByRole("group", { name: "printer-19" }).dataset["generation"]).toBe("g");
  expect(within(kept).getByRole("definition").dataset["sampling"]).toBe("off");
  const archive = screen.getByRole("group", { name: "Archive assignments" });
  expect(within(archive).getByRole("listitem").dataset["assigned"]).toBe("true");
  api.route(get, { body: { ...data, edit: { ...assigned, revision: "v2" } } });
  await click("Apply together");
  await state("saved");
  expect(saves()).toEqual([assigned]);
  expect(screen.getByRole("status").dataset["updated"]).toBe("20");
  expect(document.activeElement).toBe(screen.getByRole("heading", { level: 2 }));
  await click("Done");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Assign Bench" }));
});

test("partial selection keys include source and generation, never a channel or reused device label", async () => {
  const next = { ...device, generation: "next" };
  const other = { ...device, source: "other" };
  const channels = [
    channel,
    { ...channel, series: { ...series, channel: "second" } },
    ...[next, other].map((device) => ({ ...channel, series: { ...series, device } })),
  ];
  const original = {
    ...empty.edit,
    profiles: [...edit.profiles, { ...profile, id: "old", name: "Old" }],
    assignments: [
      { device, profile: "old" },
      { device: next, profile: "old", extra: 1 },
    ],
  };
  const { previews, saves } = open({ ...data, channels, edit: original });
  await click("Assign Bench");
  expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review 0 devices" }).disabled).toBe(true);
  await select("Select all", "Clear selection");
  fireEvent.click(screen.getByRole("checkbox", { name: "Device d · Source s · Generation next" }));
  await click("Review 1 device");
  const apply = await screen.findByRole("button", { name: "Apply together" });
  expect(previews()).toEqual([
    {
      ...original,
      assignments: [
        { device, profile: "old" },
        { device: next, profile: "bench", extra: 1 },
      ],
    },
  ]);
  fireEvent.keyDown(apply, { key: "Escape" });
  const review = await screen.findByRole("button", { name: "Review 1 device" });
  expect(document.activeElement).toBe(review);
  expect(screen.getAllByRole("checkbox", { checked: true })).toHaveLength(1);
  await click("Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Assign Bench" }));
  expect(saves()).toEqual([]);
});

test("removing an inactive assignment preserves both override lists and makes its archive dormant", async () => {
  const { api, saves } = open({ ...data, edit: assigned, channels: [] });
  const target = { machine: "machine-0" };
  api.route(post, {
    body: { ...preview, archives: { ...impact.archives, assigned_before: [target], assigned_after: [] } },
  });
  await click("Unassign Bench");
  fireEvent.click(screen.getByRole("checkbox", { name: "Device printer-0 · Source s · Generation g" }));
  await screen.findByRole("button", { name: "Review 1 device" });
  fireEvent.click(screen.getByRole("checkbox", { name: "Device printer-19 · Source s · Generation g" }));
  await click("Review 2 devices");
  const list = await screen.findByRole("group", { name: "Archive assignments" });
  expect(within(list).getByRole("listitem").dataset["assigned"]).toBe("false");
  await click("Apply together");
  await state("saved");
  expect(saves()).toEqual([{ ...assigned, assignments: assigned.assignments.slice(1, 19) }]);
});

test("profile review identifies changed readings and rules, including inactive phases and retained Off", async () => {
  const first = fleet[0];
  if (!first) throw new Error("Missing first printer");
  const input = { ...channel.rules[0], binding: first.bindings[0], rule: "rule-1", required: "every_reading" };
  const detector = { phase: "print", purpose: "detector" };
  const original = {
    ...assigned,
    profiles: [{ ...profile, schedule: [{ ...detector, sampling: "full" }] }],
    workshop: [{ ...detector, sampling: { interval_seconds: 12 } }],
    assignments: [assigned.assignments[0], assigned.assignments[19]],
    devices: [{ device: last.series.device, schedule: [{ ...detector, sampling: "off" }] }],
  };
  const { api } = open({ ...data, edit: original, channels: [{ ...first, rules: [input] }, last] });
  const rule = { binding: input.binding, rule: input.rule, before: "sufficient", after: "too_coarse" };
  const changed = {
    ...detector,
    rules: [rule],
    before: change.after,
    after: { sampling: { interval_seconds: 12 }, origin: "workshop" },
  };
  const preserved = [{ ...detector, series: last.series, origin: "device", sampling: "off" }];
  api.route(post, { body: { ...preview, preserved, impacts: [{ ...impact.impacts[0], changes: [changed] }] } });
  await select("Bench", "Printing", "Ordered automation input", "Inherit", "Keep change", "Back", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  expect(screen.getByRole("alert", { name: "" }).dataset["rules"]).toBe("1");
  const changeGroup = screen.getByRole("group", { name: "Changed readings" });
  const values = within(changeGroup).getAllByRole("definition");
  expect(values.map(({ dataset }) => [dataset["origin"], dataset["sampling"]])).toEqual([
    ["bench", "full"],
    ["workshop", "12"],
  ]);
  const affected = within(changeGroup).getByRole("alert", { name: "rule-1" });
  expect(affected.dataset["before"]).toBe("sufficient");
  expect(affected.dataset["eligibility"]).toBe("too_coarse");
  expect(screen.getByRole("status").dataset["preserved"]).toBe("1");
});

const single = { ...data, channels: [channel], edit: { ...empty.edit, profiles: [profile] } };
const reviewOne = () => select("Assign Bench", "Select all", "Review 1 device");

test("an origin-only change retains the detector input without claiming an automation change", async () => {
  const { api } = open(single);
  const sampling = { interval_seconds: 15 };
  const detector = {
    phase: "idle",
    purpose: "detector",
    rules: [],
    before: { sampling, origin: "workshop" },
    after: { sampling, origin: { profile: "bench" } },
  };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [detector] }] } });
  await reviewOne();
  const group = await screen.findByRole("group", { name: "Changed readings" });
  expect(
    within(group)
      .getAllByRole("definition")
      .map((node) => node.dataset["origin"]),
  ).toEqual(["workshop", "bench"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a failed preview retains the selection, but only a fresh review can apply it", async () => {
  const { api, previews, saves } = open(single);
  api.route(post, { status: 503 });
  await reviewOne();
  await alert("failed");
  expect(document.activeElement).toBe(screen.getByRole("alert"));
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(true);
  expect(screen.queryByRole("button", { name: "Apply together" })).toBeNull();
  api.route(post, { body: preview });
  await select("Review 1 device", "Apply together");
  await state("saved");
  expect(previews()).toEqual([saves()[0], saves()[0]]);
  expect(saves()).toEqual([{ ...single.edit, assignments: [{ device, profile: "bench" }] }]);
});

test.each([post, put])("permission loss at %s clears selections and reviewed device identities", async (route) => {
  const { api } = open(single);
  api.route(route, { status: 403 });
  await reviewOne();
  if (route === put) await click("Apply together");
  await alert("denied");
  expect(document.activeElement).toBe(screen.getByRole("alert"));
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply together" })).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(1);
});

const replacement = { ...series, device: { ...device, generation: "replacement" } };
test("registered readings outside the selection may be preserved but cannot be changed", async () => {
  const { api, saves } = open({ ...single, channels: [channel, { ...channel, series: replacement }] });
  const preserved = [{ ...off, series: replacement, origin: "device" }];
  api.route(post, { body: { ...preview, preserved } });
  await click("Assign Bench");
  fireEvent.click(screen.getByRole("checkbox", { name: "Device d · Source s · Generation g" }));
  await click("Review 1 device");
  await screen.findByRole("button", { name: "Apply together" });
  expect(screen.getByRole("status").dataset["preserved"]).toBe("0");
  await click("Cancel");
  api.route(post, { body: { ...preview, impacts: [{ series: replacement, bindings: [binding], changes: [change] }] } });
  await click("Review 1 device");
  await alert("conflict");
  expect(screen.queryByRole("button", { name: "Apply together" })).toBeNull();
  expect(saves()).toEqual([]);
});

test.each([
  { revision: "newer" },
  { impacts: [{ series: replacement, bindings: [binding], changes: [change] }] },
  { impacts: [{ series, bindings: [{ ...binding, revision: "newer" }], changes: [change] }] },
  { preserved: [{ ...off, series: replacement, origin: "series" }] },
])("a stale owner preview requires a reload and new selection", async (invalid) => {
  const { api, previews, saves } = open(single);
  api.route(post, { body: { ...preview, ...invalid } });
  await reviewOne();
  await alert("conflict");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Apply together" })).toBeNull();
  api.route(get, {
    body: { ...data, channels: [{ ...channel, series: replacement }], edit: { ...single.edit, revision: "v2" } },
  });
  await select("Reload", "Assign Bench");
  expect(screen.getByRole<HTMLInputElement>("checkbox").checked).toBe(false);
  expect(saves()).toEqual([]);
  api.route(post, { body: { ...preview, revision: "v2" } });
  await select("Select all", "Review 1 device", "Apply together");
  await state("saved");
  expect(saves()).toEqual([
    { ...single.edit, revision: "v2", assignments: [{ device: replacement.device, profile: "bench" }] },
  ]);
  expect(previews()[1]).toEqual(saves()[0]);
});

test("a retired generation cannot be silently included by Select all", async () => {
  const original = {
    ...single.edit,
    profiles: [...edit.profiles, { ...profile, id: "old", name: "Old" }],
    assignments: [{ device: replacement.device, profile: "old" }],
  };
  const { previews } = open({ ...single, edit: original });
  await reviewOne();
  await click("Cancel");
  expect(screen.getByRole<HTMLInputElement>("checkbox", { checked: false }).disabled).toBe(true);
  expect(previews()).toEqual([{ ...original, assignments: [...original.assignments, { device, profile: "bench" }] }]);
});

test("without a registration, an override identifies a device but does not make it assignable", async () => {
  const { previews } = open({ ...data, channels: [] });
  await click("Assign Bench");
  const check = screen.getByRole<HTMLInputElement>("checkbox");
  expect(check.disabled).toBe(true);
  expect(check.getAttribute("aria-describedby")).not.toBeNull();
  expect(screen.queryByRole("button", { name: "Select all" })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review 0 devices" }).disabled).toBe(true);
  expect(previews()).toEqual([]);
});

test("retention-only changes identify the affected reading without inventing a sampling change", async () => {
  const { api } = open(single);
  const before = {
    graph: { origin: "release", tiers: [{ after_seconds: 0, bucket_seconds: 0.5 }], retain_seconds: 600.5 },
    pre_event: { origin: "release", seconds: 3600, max_records: 800 },
  };
  const after = {
    graph: { origin: { profile: "bench" }, tiers: [{ after_seconds: 60, bucket_seconds: 10 }], retain_seconds: 3600 },
    pre_event: { origin: "device", seconds: 30, max_records: 100 },
  };
  const row = { series, bindings: [binding], changes: [] };
  api.route(post, { body: { ...preview, impacts: [{ ...row, retention: { before, after } }] } });
  await reviewOne();
  const group = await screen.findByRole("group", { name: "Changed readings" });
  expect(within(group).getByRole("group", { name: "Retention and buffer" }).dataset["retention"]).toBe("changed");
  expect(within(group).queryByRole("definition")).toBeNull();
  expect(screen.getByRole("status").dataset["channels"]).toBe("1");
  await click("Cancel");
  api.route(post, {
    body: { ...preview, impacts: [{ ...row, retention: { before, after: { graph: {}, pre_event: {} } } }] },
  });
  await click("Review 1 device");
  const unknown = await screen.findByRole("group", { name: "Retention and buffer" });
  expect(unknown.dataset["retention"]).toBe("unknown");
});

test("a history-only offer reviews graph changes without inventing a print buffer", async () => {
  const { api } = open({ ...single, purposes: ["history", "detector", "archive"] });
  const before = { graph: { origin: "release", tiers: [], retain_seconds: null } };
  const after = { graph: { origin: { profile: "bench" }, tiers: [], retain_seconds: 3600 } };
  const retention = { before, after };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [], retention }] } });
  await reviewOne();
  const group = await screen.findByRole("group", { name: "Changed readings" });
  expect(within(group).getByRole("group", { name: "Graph history" }).dataset["retention"]).toBe("changed");
  expect(within(group).queryByRole("group", { name: "Retention and buffer" })).toBeNull();
});
