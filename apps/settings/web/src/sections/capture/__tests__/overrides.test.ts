import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import { alert, cleanup, click, empty, enter, get, open, post, preview, select, state } from "./fixture";

afterEach(cleanup);

const device = { source: "meter", generation: "new", device: "bench" };
const retired = { ...device, generation: "old" };
const series = { device, capability: "power", channel: "a" };
const other = { ...series, channel: "b" };
const binding = { resource: { place: "dryer" }, revision: "now", from: "2026-03-01T00:00:00Z", until: null };
const profile = { profile: "lab" };
const history = { phase: "print", purpose: "history" };
const detector = { phase: "print", purpose: "detector" };
const off = { sampling: "off", origin: "series" };
const full = { sampling: "full", origin: profile };
const rule = { binding, rule: "drying", required: "every_reading", eligibility: "sufficient", interrupted: true };
const channel = {
  series,
  phase: "print",
  bindings: [binding],
  effective: [
    { ...history, ...off },
    { ...detector, ...full },
    { phase: "idle", purpose: "history", sampling: "on_change", origin: "workshop" },
    { phase: "print", purpose: "archive", sampling: "off", origin: "device" },
  ],
  rules: [rule],
};
const archive = { phase: "print", purpose: "archive", sampling: "off" };
const otherState = { phase: "idle", purpose: "archive", sampling: "on_change" };
const edit = {
  ...empty.edit,
  assignments: [{ device, ...profile }],
  profiles: [
    {
      id: "lab",
      name: "Lab",
      schedule: [
        { ...history, sampling: "full" },
        { ...detector, sampling: "full" },
      ],
    },
  ],
  workshop: [{ phase: "idle", purpose: "history", sampling: "on_change" }],
  devices: [{ device, schedule: [archive] }],
  series: [
    { series: { ...series, device: retired }, schedule: [{ ...history, sampling: "full" }] },
    { series, schedule: [{ ...history, sampling: "off" }, otherState], extra: 8 },
  ],
  archives: [
    {
      profile: "lab",
      target: binding.resource,
      policy: { id: "local", revision: "one", approval: "unchanged" },
      channels: [{ ...device, capability: "power", channel: "a", revision: "now" }],
      outcomes: ["succeeded"],
      retention_days: null,
      max_records: 10,
    },
  ],
  retention: [{ target: { device }, pre_event: { seconds: 30, max_records: 10 } }],
  future: { version: 3 },
};
const data = { ...empty, edit, channels: [channel] };
const bench = "Device bench · Source meter · Generation new";
const power = "power · Channel a";

test("each choice reports its own source and an inherited reset previews the profile before applying", async () => {
  const { api, previews, saves } = open(data);
  const change = { ...history, before: off, after: full, rules: [] };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [change] }] } });
  await click(bench);
  const rows = within(screen.getByRole("group", { name: power }));
  const graph = rows.getByRole("button", { name: "Graph history" });
  expect(graph.dataset["origin"]).toBe("series");
  expect(graph.dataset["sampling"]).toBe("off");
  expect(rows.getByRole("button", { name: "Archive input" }).dataset["origin"]).toBe("device");
  expect(rows.getByRole("button", { name: "Ordered automation input" }).dataset["profile"]).toBe("lab");
  await select("Idle");
  expect(screen.getByRole("button", { name: "Graph history" }).dataset["origin"]).toBe("workshop");
  await select("Printing", "Graph history", "Inherit", "Review changes");
  const apply = await screen.findByRole("button", { name: "Reset to inherit" });
  const next = screen.getByRole("group", { name: power });
  expect(next.dataset["profile"]).toBe("lab");
  expect(next.dataset["sampling"]).toBe("full");
  const expected = { ...edit, series: [edit.series[0], { series, schedule: [otherState], extra: 8 }] };
  expect(previews()).toEqual([expected]);
  expect(saves()).toEqual([]);
  fireEvent.click(apply);
  await state("saved");
  expect(saves()).toEqual([expected]);
});

test("device Off preserves a reading override that masks the profile and does not touch detector sampling", async () => {
  const second = { ...channel, series: other, effective: [{ ...history, ...full }] };
  const { api, previews, saves } = open({ ...data, channels: [channel, second] });
  const change = { ...history, before: full, after: { origin: "device", sampling: "off" }, rules: [] };
  api.route(post, {
    body: {
      ...preview,
      impacts: [{ series: other, bindings: [binding], changes: [change] }],
      preserved: [
        { series, ...history, ...off },
        { series, ...archive, origin: "device" },
      ],
    },
  });
  await click(bench);
  fireEvent.click(within(screen.getByRole("group", { name: power })).getByRole("button", { name: "Graph history" }));
  await select("This device", "Off", "Review changes");
  await screen.findByRole("button", { name: "Turn off" });
  expect(screen.getByRole("group", { name: power }).dataset["preserved"]).toBe("true");
  expect(screen.getByRole("group", { name: "power · Channel b" }).dataset["origin"]).toBe("device");
  expect(previews()).toEqual([
    { ...edit, devices: [{ device, schedule: [archive, { ...history, sampling: "off" }] }] },
  ]);
  expect(screen.queryByRole("alert")).toBeNull();
  await click("Cancel");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Review changes" }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Off", pressed: true }).disabled).toBe(false);
  await click("Cancel");
  const first = within(screen.getByRole("group", { name: power }));
  expect(document.activeElement).toBe(first.getByRole("button", { name: "Graph history" }));
  await click("Back");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: bench }));
  expect(saves()).toEqual([]);
});

test("a retired generation is not substituted or editable, even if another generation reports the same channel", async () => {
  open(data);
  await click("Device bench · Source meter · Generation old");
  await state("unavailable");
  expect(screen.queryByRole("button", { name: "Graph history" })).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

test("only published destinations are linked and ingress prefixes both independently", async () => {
  const ingressPath = "/api/hassio_ingress/visit";
  const devices = "/settings?category=devices";
  const automations = "/automations";
  const { element, settings } = open(data, { ingressPath, captureLinks: { devices } });
  await click(bench);
  expect(screen.getByRole("link").getAttribute("href")).toBe(`${ingressPath}${devices}`);
  await click("Ordered automation input");
  expect(screen.queryByRole("link")).toBeNull();
  element.settings = { ...settings, captureLinks: { automations } };
  await element.updateComplete;
  expect(screen.getByRole("link").getAttribute("href")).toBe(`${ingressPath}${automations}`);
  await click("Cancel");
  expect(screen.queryByRole("link")).toBeNull();
});

test("a changed binding in the preview, even on the same device, blocks the whole save", async () => {
  const { api, saves } = open(data);
  const rebound = { ...binding, resource: { machine: "replacement" } };
  const change = { ...history, before: off, after: full, rules: [] };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [rebound], changes: [change] }] } });
  await select(bench, "Graph history", "Inherit", "Review changes");
  await alert("conflict");
  expect(screen.queryByRole("button", { name: "Reset to inherit" })).toBeNull();
  expect(saves()).toEqual([]);
});

test("a missing rule impact cannot be interpreted as unchanged detector eligibility", async () => {
  const { api, saves } = open(data);
  const change = { ...detector, before: full, after: off, rules: [] };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [change] }] } });
  await select(bench, "Ordered automation input", "Off", "Review changes");
  await alert("conflict");
  expect(screen.queryByRole("button", { name: "Turn off" })).toBeNull();
  expect(saves()).toEqual([]);
});

test("editing the assigned profile leaves a reading explicitly off through save and reload", async () => {
  const { api, saves } = open(data);
  const profiles = [
    {
      id: "lab",
      name: "Lab",
      schedule: [
        { ...detector, sampling: "full" },
        { ...history, sampling: "on_change" },
      ],
    },
  ];
  api.route(post, { body: { ...preview, preserved: [{ series, ...history, ...off }] } });
  await select("Lab", "Printing", "Graph history", "On change", "Keep change", "Back", "Review changes");
  api.route(get, { body: { ...data, edit: { ...edit, profiles, revision: "v2" } } });
  await select("Apply change", bench);
  expect(saves()).toEqual([{ ...edit, profiles }]);
  const graph = screen.getByRole("button", { name: "Graph history" });
  expect(graph.dataset["origin"]).toBe("series");
  expect(graph.dataset["sampling"]).toBe("off");
  await click("Graph history");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Off", pressed: true }).disabled).toBe(false);
});

test("a reading stays explicitly off when the only change underneath it is the device", async () => {
  const { api, previews } = open({ ...data, edit: { ...edit, devices: [] } });
  api.route(post, { body: { ...preview, preserved: [{ series, ...history, ...off }] } });
  await select(bench, "Graph history", "This device", "On change", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  const result = screen.getByRole("group", { name: power });
  expect(result.dataset["sampling"]).toBe("off");
  expect(result.dataset["origin"]).toBe("series");
  expect(result.dataset["preserved"]).toBe("true");
  expect(previews()).toEqual([{ ...edit, devices: [{ device, schedule: [{ ...history, sampling: "on_change" }] }] }]);
});

test("a newly sufficient input still needs fresh evidence after an interruption", async () => {
  const required = { interval_seconds: 10 };
  const rules = [{ ...rule, eligibility: "too_coarse", required }];
  const before = { origin: "device", sampling: { interval_seconds: 20 } };
  const devices = [{ device, schedule: [{ ...detector, sampling: before.sampling }] }];
  const effective = [{ ...detector, ...before }];
  const { api, previews } = open({ ...data, edit: { ...edit, devices }, channels: [{ ...channel, rules, effective }] });
  const change = {
    ...detector,
    before,
    after: { origin: "series", sampling: required },
    rules: [{ rule: "drying", binding, before: "too_coarse", after: "sufficient" }],
  };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [change] }] } });
  await select(bench, "Ordered automation input");
  expect(screen.getByRole("alert").dataset["eligibility"]).toBe("too_coarse");
  await click("Interval");
  enter("Interval (seconds)", "10");
  await select("This reading", "Review changes");
  await screen.findByRole("button", { name: "Apply change" });
  const result = screen.getByRole("group", { name: "drying" });
  expect(result.dataset["eligibility"]).toBe("sufficient");
  expect(result.dataset["interrupted"]).toBe("true");
  expect(screen.getByRole("group", { name: power }).dataset["sampling"]).toBe("10");
  expect(previews()).toMatchObject([{ devices }]);
});

test("a demotion clears an open override, including its rule and binding details", async () => {
  const { element, settings, runtime, saves } = open(data);
  await select(bench, "Ordered automation input", "Off");
  const session = { epoch: 2, access: { role: "member", profile: "admin", version: 2, printer_ids: null } } as const;
  runtime.setSession(session);
  element.settings = { ...settings, session };
  await element.updateComplete;
  expect(screen.queryByRole("group", { name: "drying" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
  expect(saves()).toEqual([]);
});

test("removing a device choice restores the workshop, without touching a reading override or another purpose", async () => {
  const { api, previews } = open({ ...data, channels: [{ ...channel, rules: [] }] });
  const change = {
    phase: "print",
    purpose: "archive",
    before: { sampling: "off", origin: "device" },
    after: { sampling: "off", origin: "workshop" },
    rules: [],
  };
  api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [change] }] } });
  await select(bench, "Archive input", "This device", "Inherit", "Review changes");
  await screen.findByRole("button", { name: "Reset to inherit" });
  expect(screen.getByRole("group", { name: power }).dataset["origin"]).toBe("workshop");
  expect(previews()).toEqual([{ ...edit, devices: [{ device, schedule: [] }] }]);
});

test.each(["disabled", "too_coarse"] as const)(
  "review distinguishes %s input from interrupted evidence",
  async (after) => {
    const { api, previews } = open(data);
    const stop = after === "disabled";
    const sampling = stop ? "off" : { interval_seconds: 10 };
    const rules = [{ rule: "drying", binding, before: "sufficient", after }];
    const change = { ...detector, before: full, after: { origin: "series", sampling }, rules };
    api.route(post, { body: { ...preview, impacts: [{ series, bindings: [binding], changes: [change] }] } });
    await select(bench, "Ordered automation input");
    const input = screen.getByRole("group", { name: "drying" });
    expect(input.dataset["eligibility"]).toBe("sufficient");
    expect(input.dataset["interrupted"]).toBe("true");
    await click(stop ? "Off" : "Interval");
    if (!stop) {
      enter("Interval (seconds)", "0");
      await click("Review changes");
      await alert("interval");
      expect(document.activeElement).toBe(screen.getByRole("textbox"));
      enter("Interval (seconds)", "10");
    }
    await click("Review changes");
    const warning = await screen.findByRole("alert");
    expect(warning.dataset["eligibility"]).toBe(after);
    expect(warning.dataset["interrupted"]).toBe("true");
    expect(warning.getAttribute("aria-describedby")).not.toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(previews()).toMatchObject([
      {
        series: [
          edit.series[0],
          { schedule: [{ ...history, sampling: "off" }, otherState, { ...detector, sampling }] },
        ],
      },
    ]);
  },
);

test("a stale binding or denied review cannot apply, and reloading never replays a selection", async () => {
  const { api, saves } = open(data);
  api.route(post, { status: 409 });
  await select(bench, "Ordered automation input", "Off", "Review changes");
  await alert("conflict");
  api.route(get, { body: { ...data, edit: { ...edit, revision: "v2" } } });
  api.route(post, { status: 403 });
  await select("Reload", bench, "Ordered automation input");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review changes" }).disabled).toBe(true);
  await select("Off", "Review changes");
  await alert("denied");
  expect(screen.queryByRole("group", { name: "drying" })).toBeNull();
  expect(screen.queryByRole("button", { name: bench })).toBeNull();
  expect(saves()).toEqual([]);
});
