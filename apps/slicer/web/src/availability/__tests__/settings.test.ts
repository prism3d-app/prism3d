import { expect, test } from "bun:test";
import { browserPicker, browserSettings, type Distribution } from "../picker";

const target = { printer: "example", nozzleMicrons: 400 };
const build = { ...target, key: "stock", slots: 1, approved: true, qualified: true, browserSupported: true };
const enabled = new Set(["stock", "missing"]);
const stock = { name: "Example", allowed: true, builds: [build] };

test("Settings lists distinct usable targets for each fork and keeps off-device choices visible", () => {
  const second = { printer: "other", nozzleMicrons: 600 };
  const builds = [
    build,
    { ...build, key: "newer" },
    { ...build, ...second, key: "second" },
    { ...build, key: "revoked", nozzleMicrons: 800, approved: false },
  ];
  const distributions = new Map([
    ["stock", { ...stock, builds }],
    ["fork", { ...stock, allowed: false }],
  ]);
  const input = { distributions, enabled };
  expect(browserSettings(input)).toEqual([
    { distributionId: "stock", name: "Example", enabled: true, restriction: null, targets: [target, second] },
    { distributionId: "fork", name: "Example", enabled: false, restriction: "policy", targets: [] },
    { distributionId: "missing", name: "missing", enabled: true, restriction: "missing", targets: [] },
  ]);
  const plate = { ...input, saved: null, preferred: "stock" };
  expect(browserPicker({ ...plate, target: second }).choices).toEqual(["stock"]);
  expect(browserPicker({ ...plate, target: { ...target, nozzleMicrons: 800 } }).choices).toEqual([]);
});

const restrictions: [string, Distribution["builds"]][] = [
  ["build", []],
  ["approval", [{ ...build, approved: false }]],
  [
    "qualification",
    [
      { ...build, approved: false },
      { ...build, key: "other", qualified: false },
    ],
  ],
  ["browser", [{ ...build, browserSupported: false }]],
];

for (const [restriction, builds] of restrictions) {
  test(`Settings and the plate agree on ${restriction} without combining different builds`, () => {
    const distributions = new Map([["stock", { ...stock, builds }]]);
    const input = { distributions, enabled };
    expect(browserSettings(input)[0]).toMatchObject({ restriction, targets: [] });
    const picker = browserPicker({ ...input, target, preferred: "stock", saved: null });
    expect(picker.decision).toMatchObject({ status: "refused", reason: restriction });
  });
}
