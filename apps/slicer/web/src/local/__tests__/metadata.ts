import type { EngineDescription, ProfileCatalog } from "@prism3d/slicer-sdk/protocol";
import type { Selection } from "../../open/plate-plans";

const preset = (id: string) => ({ id, sha256: "a".repeat(64) });
const machine = preset("machine");
const processPin = preset("process");
const filament = preset("PLA");
const distribution = { id: "one", repository: "https://example.invalid/one", release: "1", commit: "b".repeat(40) };
const profiles = {
  distributionId: "one",
  catalogVersion: "1",
  catalogSha256: "c".repeat(64),
  machine,
  process: processPin,
  filaments: [filament],
};
const target = { printer: "fixture", nozzleMicrons: 400 };
const build = {
  packageId: "one.package",
  packageVersion: "1",
  manifestSha256: "d".repeat(64),
  adapterSha256: "e".repeat(64),
  artifactSha256: "f".repeat(64),
  runtime: "slice-v1",
};
export const description: EngineDescription = {
  selection: { protocol: 1, distribution, profiles, target, format: "fixture", build },
  features: [],
  tools: 1,
  maxInputBytes: 36,
  maxOutputBytes: 36,
  settings: [{ scope: "process", key: "walls", type: "number", min: 1, max: 4, unit: "count" }],
};
export const catalog: ProfileCatalog = {
  distributionId: profiles.distributionId,
  catalogSha256: profiles.catalogSha256,
  presets: [
    { scope: "machine", ...machine, values: {} },
    { scope: "process", ...processPin, values: { walls: 2 } },
    { scope: "filament", ...filament, values: {} },
  ],
};

export function available(...selections: Selection[]) {
  const distributions = new Map(
    selections.map(({ distributionId, slots, key }) => {
      const builds = [{ ...target, slots, key, approved: true, qualified: true, browserSupported: true }];
      return [distributionId, { name: "Test", allowed: true, builds }] as const;
    }),
  );
  return {
    enabled: new Set(distributions.keys()),
    distributions,
  };
}

export function job(...selections: Selection[]) {
  return {
    availability: () => available(...selections),
    lifetime: new AbortController().signal,
    cancel: new AbortController().signal,
    timeoutMs: 5000,
    onEvent: () => {},
    source: () => ({
      profiles: async () => catalog,
      worker: async () => {
        throw new Error("unexpected worker");
      },
    }),
  };
}
