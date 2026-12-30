import type { BrowserDistribution } from "../../../shared/web/src/runtime";

/** Isolated browser test metadata only: there are no package URLs or engine implementations. */
export function browserEngineSettingsFixture(): ReadonlyMap<string, BrowserDistribution> {
  const build = {
    key: "fixture",
    slots: 1,
    printer: "Test printer",
    nozzleMicrons: 400,
    approved: true,
    qualified: true,
    browserSupported: true,
  };
  return new Map([
    ["fixture-one", { name: "First fixture engine", allowed: true, builds: [build] }],
    ["fixture-two", { name: "Second fixture engine", allowed: true, builds: [build] }],
    ["fixture-locked", { name: "Policy-restricted fixture", allowed: false, builds: [build] }],
  ]);
}
