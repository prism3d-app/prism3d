import { expect, test } from "bun:test";
import { type Profile, readJob, readProfiles } from "../wire";

const offer: Profile = {
  server: "orca_slicer",
  version: "2.5.5+test-version",
  preview: null,
  target: { maker: "other", model: "Example", nozzle_microns: 400 },
  settings: {
    slicer: "orca_slicer",
    profiles: { printer: "Example", process: "Standard", filaments: ["PLA"], overrides: { layer_height: "0.2" } },
  },
};
const headers = {
  request: { id: "job" },
  attempt: "28b3e739-0500-4c58-adb5-79e6a128a469",
  server: offer.server,
  version: offer.version,
};

function decode(state: unknown, reply = headers, id = "plate") {
  return readJob({ ...reply, plates: [{ id, state }] }, "job", "plate")?.state;
}

test("profiles tie the selectable vendor settings and printer to the named server", () => {
  expect(readProfiles([offer])).toEqual([offer]);
  expect(readProfiles([{ ...offer, target: { ...offer.target, nozzle_microns: 0 } }])).toBeUndefined();
  expect(readProfiles([{ ...offer, settings: { ...offer.settings, slicer: "bambu_studio" } }])).toBeUndefined();
  expect(
    readProfiles([
      { ...offer, settings: { ...offer.settings, profiles: { ...offer.settings.profiles, filaments: [] } } },
    ]),
  ).toBeUndefined();
});

test("job reads cannot substitute another job, attempt shape, engine or plate", () => {
  expect(decode("waiting")).toEqual({ status: "waiting" });
  expect(decode("waiting", { ...headers, request: { id: "other" } })).toBeUndefined();
  expect(decode("waiting", { ...headers, attempt: "invalid" })).toBeUndefined();
  expect(decode("waiting", { ...headers, server: "bambu_studio" }, "other")).toBeUndefined();
});

test.each([
  ["edited", { status: "unavailable" }],
  ["slice_again", { status: "unavailable" }],
  ["superseded", { status: "unavailable" }],
  [{ failed: "invalid_input" }, { status: "failed", reason: "invalid_input" }],
  [{ failed: { unavailable: "version_changed" } }, { status: "failed", reason: "unavailable" }],
  [{ running: 40 }, { status: "running", progress: 40 }],
  [{ running: 101 }, undefined],
] as const)("only valid progress and terminal outcomes are published", (state, expected) => {
  expect(decode(state)).toEqual(expected);
});

test("a sliced result exposes bounded metadata: exact digest, lengths and plain typed messages", () => {
  const checksum = Array.from({ length: 32 }, (_, index) => index);
  const messages = [{ level: "warning", text: "A warning from the slicer", code: "walls" }] as const;
  const sliced = { checksum, size: 42, summary: { format: "gcode", messages } };
  expect(decode({ sliced })).toEqual({ status: "sliced", result: { checksum, size: 42, format: "gcode", messages } });
  expect(decode({ sliced: { ...sliced, checksum: [256, ...checksum.slice(1)] } })).toBeUndefined();
  expect(decode({ sliced: { ...sliced, size: 0 } })).toBeUndefined();
  expect(decode({ sliced: { ...sliced, summary: { format: "other", messages: [] } } })).toBeUndefined();
  expect(
    decode({ sliced: { ...sliced, summary: { ...sliced.summary, messages: [{ level: 3, text: "Wrong" }] } } }),
  ).toBeUndefined();
});
