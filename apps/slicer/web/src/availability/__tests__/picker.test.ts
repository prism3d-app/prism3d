import { expect, test } from "bun:test";
import { browserPicker, type Distribution } from "../picker";

const target = { printer: "example-one", nozzleMicrons: 400 };
const saved = { distributionId: "fork", key: "build-one-profiles-one", slots: 2 };
const build = { ...target, key: saved.key, slots: 2, approved: true, qualified: true, browserSupported: true };
const stock: Distribution = { name: "Example", allowed: true, builds: [build] };
const both = new Set(["stock", "fork"]);

function catalog(fork: Distribution) {
  return new Map([
    ["stock", stock],
    ["fork", fork],
  ]);
}

const plate = { target, distributions: catalog(stock), enabled: both, preferred: "stock", saved: null };

test("even identical names and builds have independent personal choices", () => {
  const picker = browserPicker({ ...plate, enabled: new Set(["fork"]), preferred: null });
  expect(picker.rows).toEqual([
    { distributionId: "stock", name: "Example", enabled: false, restriction: null },
    { distributionId: "fork", name: "Example", enabled: true, restriction: null },
  ]);
  expect(picker.choices).toEqual(["fork"]);
  expect(picker.decision).toEqual({ status: "choose" });
});

test("a new plate uses the preferred distribution, not the first eligible one", () => {
  const picker = browserPicker({ ...plate, preferred: "fork" });
  expect(picker.choices).toEqual(["stock", "fork"]);
  expect(picker.decision).toEqual({ status: "available", source: "default", distributionId: "fork" });
});

test("a disabled saved selection points to Settings instead of falling back to the printer default", () => {
  const picker = browserPicker({ ...plate, saved, enabled: new Set(["stock"]) });
  expect(picker.choices).toEqual(["stock"]);
  expect(picker.decision).toEqual({
    status: "refused",
    source: "saved",
    distributionId: "fork",
    reason: "disabled",
    action: "settings",
  });
});

test("a disabled default stays off even with one compatible alternative", () => {
  const picker = browserPicker({ ...plate, enabled: new Set(["fork"]) });
  expect(picker.decision).toEqual({
    status: "refused",
    source: "default",
    distributionId: "stock",
    reason: "disabled",
    action: "settings",
  });
});

test("no enabled distributions offers Settings, not the first known engine", () => {
  const picker = browserPicker({ ...plate, enabled: new Set() });
  expect(picker.choices).toEqual([]);
  expect(picker.decision).toEqual({ status: "refused", reason: "none-enabled", action: "settings" });
});

test("a distribution without any build is unavailable even as a default", () => {
  const distributions = catalog({ ...stock, builds: [] });
  const picker = browserPicker({ ...plate, distributions, preferred: "fork" });
  expect(picker.choices).toEqual(["stock"]);
  expect(picker.decision).toMatchObject({ status: "refused", source: "default", reason: "build" });
});

test("an enabled distribution missing from current metadata is not permission to use cached bytes", () => {
  const picker = browserPicker({ ...plate, saved, distributions: new Map([["stock", stock]]) });
  expect(picker.choices).toEqual(["stock"]);
  expect(picker.decision).toEqual({
    status: "refused",
    source: "saved",
    distributionId: "fork",
    reason: "missing",
    action: "settings",
  });
});

test("host denial takes precedence over personal availability and clears only when policy allows", () => {
  const denied = catalog({ ...stock, allowed: false });
  const picker = browserPicker({ ...plate, saved, distributions: denied });
  expect(picker.choices).toEqual(["stock"]);
  expect(picker.decision).toEqual({
    status: "refused",
    source: "saved",
    distributionId: "fork",
    reason: "policy",
    action: "settings",
  });
  expect(browserPicker({ ...plate, distributions: denied, enabled: new Set() }).rows[1]).toEqual({
    distributionId: "fork",
    name: "Example",
    enabled: false,
    restriction: "policy",
  });
  expect(browserPicker({ ...plate, saved }).decision).toEqual({
    status: "available",
    source: "saved",
    distributionId: "fork",
  });
});

const restrictions = [
  ["printer", { printer: "example-two" }],
  ["nozzle", { nozzleMicrons: 600 }],
  ["approval", { approved: false }],
  ["qualification", { qualified: false }],
  ["browser", { browserSupported: false }],
] as const;

for (const [reason, change] of restrictions) {
  test(`the preferred engine needs a matching ${reason} on the same build`, () => {
    const distributions = catalog({ ...stock, builds: [{ ...build, ...change }] });
    const picker = browserPicker({ ...plate, distributions, preferred: "fork" });
    expect(picker.choices).toEqual(["stock"]);
    expect(picker.rows[1]?.restriction).toBe(reason);
    expect(picker.decision).toEqual({
      status: "refused",
      source: "default",
      distributionId: "fork",
      reason,
      action: "settings",
    });
  });
}

test("approval and qualification on different builds cannot combine into a choice", () => {
  const builds = [
    { ...build, approved: false },
    { ...build, key: "other", qualified: false },
  ];
  const distributions = catalog({ ...stock, builds });
  const picker = browserPicker({ ...plate, enabled: new Set(["fork"]), preferred: null, distributions });
  expect(picker.choices).toEqual([]);
  expect(picker.decision).toEqual({ status: "refused", reason: "none-available", action: "settings" });
});

for (const [field, change] of [
  ["selection key", { key: "new-build" }],
  ["filament count", { slots: 1 }],
] as const) {
  test(`a different ${field} is a possible explicit switch, not the saved selection`, () => {
    const distributions = catalog({ ...stock, builds: [{ ...build, ...change }] });
    const picker = browserPicker({ ...plate, distributions, saved });
    expect(picker.choices).toEqual(["stock", "fork"]);
    expect(picker.decision).toEqual({
      status: "refused",
      source: "saved",
      distributionId: "fork",
      reason: "build",
      action: "settings",
    });
  });
}

test("a compatible newer build cannot rescue a revoked pin", () => {
  const builds = [
    { ...build, approved: false },
    { ...build, key: "new-build" },
  ];
  const distributions = catalog({ ...stock, builds });
  const picker = browserPicker({ ...plate, distributions, saved });
  expect(picker.choices).toEqual(["stock", "fork"]);
  expect(picker.decision).toEqual({
    status: "refused",
    source: "saved",
    distributionId: "fork",
    reason: "approval",
    action: "settings",
  });
});

test("listing, disabling and re-enabling a saved engine never read package data", () => {
  const loads: string[] = [];
  function instrument(name: string) {
    return {
      ...stock,
      name,
      get package() {
        loads.push(name);
        return new Uint8Array();
      },
    };
  }
  const distributions = new Map([
    ["stock", instrument("Stock")],
    ["fork", instrument("Fork")],
  ]);
  const original = { ...plate, distributions, saved: Object.freeze({ ...saved }) };
  const disabled = browserPicker({ ...original, enabled: new Set() });
  expect(disabled.decision).toMatchObject({ source: "saved", reason: "disabled" });
  expect(browserPicker(original).decision).toEqual({ status: "available", source: "saved", distributionId: "fork" });
  expect(loads).toEqual([]);
});
