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

const target = { machine: "printer" };
const machine = { ...binding, resource: target };
const nozzle = { device, capability: "temperature", channel: "a" };
const bed = { ...nozzle, channel: "b" };
const twin = { ...device, source: "other" };
const second = { ...nozzle, device: twin };
const edit = { ...empty.edit, profiles: [{ name: "Standard", id: "standard", schedule: [] }] };
const history = { phase: "idle", purpose: "history" } as const;
const before = { origin: "workshop", sampling: "off" } as const;
const after = { origin: { profile: "standard" }, sampling: "full" } as const;
const printer = {
  ...channel,
  series: nozzle,
  bindings: [machine],
  rules: [],
  effective: [{ ...history, ...before }],
};
const names = {
  series: nozzle,
  device: "Cedar",
  reading: "Nozzle",
  bindings: [{ binding: machine, name: "Core One", rules: [] }],
};
const fleet = {
  ...empty,
  edit,
  channels: [printer, { ...printer, series: bed }, { ...printer, series: second, bindings: [] }],
  display: [{ ...names, series: second, bindings: [] }, { ...names, series: bed, reading: "Bed" }, names],
};
const cedar = "Cedar · Device d · Source s · Generation g";
const other = "Cedar · Device d · Source other · Generation g";

test("profiles with the same name stay distinct when reassigning and reviewing a device", async () => {
  const profiles = ["existing", "next"].map((id) => ({ name: "Lab", id, schedule: [] }));
  const base = { ...edit, profiles, assignments: [{ device, profile: "existing" }] };
  const { api, previews } = open({ ...fleet, edit: base });
  api.route(post, { body: { ...preview, display: fleet.display } });
  await select("Lab (existing)", "Cancel", "Assign Lab (next)");
  fireEvent.click(screen.getByRole("checkbox", { name: cedar }));
  await click("Review 1 device");
  expect((await screen.findByText("Lab (existing) → Lab (next)")).hidden).toBe(false);
  expect(previews()).toEqual([{ ...base, assignments: [{ device, profile: "next" }] }]);
});

test.each([false, true])(
  "conflicting device and target names fall back to identity in either order",
  async (reverse) => {
    const renamed = {
      ...names,
      series: bed,
      device: "Birch",
      reading: "Bed",
      bindings: [{ binding: machine, name: "Core Two", rules: [] }],
    };
    const available = [nozzle, bed].map(({ capability, channel }) => ({
      target,
      channel: { ...device, capability, channel, revision: machine.revision },
    }));
    const archive_options = {
      max_channels: 2,
      max_records: 20,
      max_retention_days: 7,
      policies: [],
      channels: [
        ...(reverse ? available.reverse() : available),
        { target: binding.resource, channel: { ...device, capability: "power", channel: "other", revision: "a" } },
      ],
    };
    open({
      ...fleet,
      channels: reverse ? [...fleet.channels].reverse() : fleet.channels,
      display: [names, renamed],
      archive_options,
    });
    await select("Device d · Source s · Generation g", "Back", "Assign Standard");
    const before = within(screen.getByRole("region", { name: "Before assignment" }));
    expect(before.getAllByText("Machine printer")).toHaveLength(2);
    await select("Cancel", "Standard", "Session archives", "Machine printer", "Selected readings");
    const name = "Bed · Device d · Source s · Generation g · Binding a";
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name }).disabled).toBe(false);
  },
);

test("duplicate names retain the selected source through assignment review, save and receipt", async () => {
  const { api, previews, saves } = open(fleet);
  const assigned = { ...edit, assignments: [{ device, profile: "standard" }] };
  const changes = [{ ...history, before, after, rules: [] }];
  api.route(post, {
    body: {
      ...preview,
      display: fleet.display,
      impacts: [{ series: nozzle, bindings: [machine], changes }],
      preserved: [{ ...history, series: bed, origin: "series", sampling: "off" }],
    },
  });
  await click("Assign Standard");
  const choice = screen.getByRole("checkbox", { name: cedar });
  expect(choice.getAttribute("aria-describedby")).not.toBeNull();
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: other }).checked).toBe(false);
  const details = within(screen.getByRole("region", { name: "Before assignment" }));
  expect(details.getAllByText("Core One")).toHaveLength(2);
  fireEvent.click(choice);
  await click("Review 1 device");
  const changed = within(await screen.findByRole("group", { name: "Changed readings" }));
  expect(changed.getByText(cedar).hidden).toBe(false);
  expect(changed.getByText("Nozzle").hidden).toBe(false);
  const kept = within(screen.getByRole("group", { name: "Preserved overrides" }));
  expect(kept.getByRole("group", { name: cedar }).dataset["generation"]).toBe("g");
  expect(kept.getByText("Bed").hidden).toBe(false);
  expect(previews()).toEqual([assigned]);
  api.route(get, { body: { ...fleet, edit: { ...assigned, revision: "v2" } } });
  await click("Apply together");
  await state("saved");
  expect(saves()).toEqual([assigned]);
  expect(screen.getByText(cedar).hidden).toBe(false);
  expect(screen.queryByText(other)).toBeNull();
});

test("temperature controls identify the exact reading and restore focus without using its name as a key", async () => {
  const { api, previews } = open(fleet);
  const choice = { ...history, sampling: "full" };
  const change = { ...history, before, after: { origin: "series", sampling: "full" }, rules: [] };
  api.route(post, {
    body: { ...preview, display: fleet.display, impacts: [{ series: bed, bindings: [machine], changes: [change] }] },
  });
  await click(cedar);
  const nozzleRows = within(screen.getByRole("group", { name: "Nozzle" }));
  expect(nozzleRows.getByRole("button", { name: "Nozzle · Graph history" }).dataset["origin"]).toBe("workshop");
  await select("Bed · Graph history", "Every received reading", "Review changes");
  expect((await screen.findByRole("group", { name: "Bed" })).dataset["sampling"]).toBe("full");
  expect(previews()).toEqual([{ ...edit, series: [{ series: bed, schedule: [choice] }] }]);
  await select("Cancel", "Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Bed · Graph history" }));
  await click("Back");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: cedar }));
});

test("duplicate reading names stay distinct within a device; a retired generation cannot inherit names", async () => {
  const retired = { ...device, generation: "old" };
  const stale = { ...nozzle, device: retired };
  open({
    ...fleet,
    edit: { ...edit, series: [{ series: stale, schedule: [] }] },
    display: [names, { ...names, series: bed }, { ...names, series: stale }],
  });
  await click("Device d · Source s · Generation old");
  await state("unavailable");
  expect(screen.queryByText("Nozzle")).toBeNull();
  await select("Back", "Cedar");
  const reading = within(screen.getByRole("group", { name: "Nozzle · temperature · Channel b" }));
  expect(reading.getByRole("button").dataset["sampling"]).toBe("off");
});

const detector = { phase: "idle", purpose: "detector" };
const full = { origin: "workshop", sampling: "full" };
const meter = { ...channel, effective: [{ ...detector, ...full }] };
const dryer = { binding, name: "Sunlu dryer", rules: [{ rule: "one", name: "Detect drying" }] };
const power = { series, device: "Bench meter", reading: "Power in watts", bindings: [dryer] };
const drying = { ...empty, channels: [meter], display: [power] };
const rules = [{ rule: "one", binding, before: "sufficient", after: "disabled" }];
const changes = [{ ...detector, before: full, after: { origin: "series", sampling: "off" }, rules }];
const warning = { ...preview, impacts: [{ series, bindings: [binding], changes }] };

test("an unnamed meter keeps its own identity with the named reading and place as context", async () => {
  open({ ...drying, display: [{ ...power, device: null }] });
  const meter = await screen.findByRole("button", { name: "Device d · Source s · Generation g" });
  const description = document.getElementById(meter.getAttribute("aria-describedby") ?? "");
  expect(description?.textContent?.split(" · ")).toEqual(expect.arrayContaining(["Power in watts", "Sunlu dryer"]));
  fireEvent.click(meter);
  expect((await screen.findByRole("group", { name: "Power in watts" })).hidden).toBe(false);
});

test("duplicate rule names qualify the affected rule, but an unrelated rule cannot label a missing input", async () => {
  const also = { ...channel.rules[0], rule: "two", eligibility: "disabled" };
  const unnamed = { ...channel.rules[0], rule: "three" };
  const inputs = [channel.rules[0], also, unnamed];
  const rules = [
    { rule: "two", name: "Detect drying" },
    { rule: "one", name: "Detect drying" },
  ];
  const display = [{ ...power, bindings: [{ ...dryer, rules }] }];
  open({ ...drying, channels: [{ ...meter, rules: inputs }], display });
  await select("Bench meter", "Power in watts · Ordered automation input");
  expect(screen.getByRole("alert", { name: "Detect drying · Rule two" }).dataset["eligibility"]).toBe("disabled");
  expect(screen.getByRole("group", { name: "Detect drying · Rule one" }).dataset["eligibility"]).toBe("sufficient");
  expect(screen.getByRole("group", { name: "three" }).dataset["eligibility"]).toBe("sufficient");
});

test("review uses the preview's exact rule name and loses all private labels on denied save", async () => {
  const { api } = open(drying);
  const renamed = { ...dryer, rules: [{ rule: "one", name: "Dryer started" }] };
  api.route(post, { body: { ...warning, display: [{ ...power, bindings: [renamed] }] } });
  api.route(put, { status: 403 });
  await select("Bench meter", "Power in watts · Ordered automation input");
  expect(screen.getByRole("group", { name: "Detect drying" }).dataset["eligibility"]).toBe("sufficient");
  await select("Off", "Review changes");
  const alertInput = await screen.findByRole("alert", { name: "Dryer started" });
  expect(alertInput.dataset["eligibility"]).toBe("disabled");
  expect(alertInput.dataset["before"]).toBe("sufficient");
  expect(within(alertInput).getByText("Sunlu dryer · Binding a · From 2026-01-01T00:00:00Z").hidden).toBe(false);
  await click("Turn off");
  await alert("denied");
  expect(screen.queryByRole("alert", { name: "Dryer started" })).toBeNull();
  expect(screen.queryByText("Bench meter")).toBeNull();
});

test.each([
  { ...binding, revision: "earlier" },
  { ...binding, resource: { machine: "dryer" } },
  { ...binding, from: "2025-01-01T00:00:00Z" },
  { ...binding, until: "2026-02-01T00:00:00Z" },
])("replaced binding metadata cannot label current inputs or preview warnings", async (old) => {
  const display = [{ ...power, bindings: [{ ...dryer, binding: old }] }];
  const { api } = open({ ...drying, display });
  api.route(post, { body: { ...warning, display } });
  await select("Bench meter", "Power in watts · Ordered automation input");
  expect(screen.getByRole("group", { name: "one" }).dataset["eligibility"]).toBe("sufficient");
  await select("Off", "Review changes");
  const input = await screen.findByRole("alert", { name: "one" });
  expect(within(input).getByText("Place dryer · Binding a · From 2026-01-01T00:00:00Z").hidden).toBe(false);
});

test("sparse archive metadata names the registered reading even when its target has no name", async () => {
  const reading = { ...device, capability: "temperature", channel: "a", revision: "a" };
  const archive_options = {
    max_channels: 1,
    max_records: 20,
    max_retention_days: 7,
    policies: [],
    channels: [{ target, channel: reading }],
  };
  open({ ...fleet, display: [{ ...names, device: null, bindings: [] }], archive_options });
  await select("Standard", "Session archives", "Selected readings");
  const name = "Nozzle · Device d · Source s · Generation g · Binding a";
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name }).disabled).toBe(false);
});

test("archive choices and review never relabel a replaced binding or move its selection", async () => {
  const policy = { id: "storage", approval: "ok", revision: "1" };
  const reading = { ...device, capability: "temperature", channel: "a", revision: "a" };
  const previous = { ...reading, revision: "old" };
  const rule = {
    target,
    channels: [previous],
    policy,
    profile: "standard",
    outcomes: ["failed"],
    max_records: 10,
    retention_days: null,
  };
  const archive_options = {
    max_channels: 1,
    max_records: 20,
    max_retention_days: 7,
    policies: [{ policy, name: "Local" }],
    channels: [
      { target, channel: reading },
      { target: binding.resource, channel: { ...device, capability: "power", channel: "other", revision: "a" } },
    ],
  };
  const archives = {
    before: [rule],
    after: [{ ...rule, channels: [reading] }],
    assigned_before: [],
    assigned_after: [],
  };
  const { api, previews } = open({ ...fleet, edit: { ...edit, archives: [rule] }, archive_options });
  api.route(post, { body: { ...preview, display: fleet.display, archives } });
  await select("Standard", "Session archives", "Core One", "Selected readings");
  const name = `Nozzle · ${cedar} · Binding a`;
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name }).disabled).toBe(true);
  const old = "temperature · Channel a · Device d · Source s · Generation g · Binding old";
  fireEvent.click(screen.getByRole("checkbox", { name: `${old} · Unavailable`, checked: true }));
  fireEvent.click(await screen.findByRole("checkbox", { name, checked: false }));
  await select("Keep readings", "Review limits");
  const next = await screen.findByRole("group", { name: "New archive rule" });
  expect(within(next).getByRole("listitem").textContent).toBe(name);
  const prior = screen.getByRole("group", { name: "Previous archive rule" });
  expect(within(prior).getByRole("listitem").textContent).toBe(old);
  expect(previews()).toEqual([{ ...edit, archives: archives.after }]);
});

test("malformed owner display data prevents editing or applying until corrected", async () => {
  const display = [{ ...power, bindings: [{ ...dryer, rules: [{ name: "Unknown" }] }] }];
  const { api, saves } = open({ ...drying, display });
  await alert("unavailable");
  api.route(get, { body: drying });
  api.route(post, { body: { ...warning, display } });
  await select("Try again", "Bench meter", "Power in watts · Ordered automation input", "Off", "Review changes");
  await alert("failed");
  expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  expect(saves()).toEqual([]);
});
