import { expect, mock, test } from "bun:test";
import type { RequestContext, Resource } from "@prism3d/shared/runtime";
import { printersOwner } from "../../../fleet-data/resources";
import {
  type Channel,
  currentResource,
  type Gap,
  graphResource,
  type PrintGraph,
  PrintReadError,
  type PrintSelection,
  type Sample,
} from "../print-data";

const bed: Channel = { id: "00000000-0000-4000-b000-000000000001", capability: "temperature", label: "Bed" };
const fan: Channel = { id: bed.id, capability: "fan_speed", label: null };
const from = "2026-05-02T10:00:00.000000001Z";
const before = "2026-05-02T10:00:00Z";
const at = "2026-05-02T10:01:00Z";
const to = "2026-05-02T10:02:00Z";
const print: PrintSelection = {
  printer_id: "atlas",
  job_id: "00000000-0000-4000-b000-000000000002",
  name: "gear.gcode",
  printer_name: null,
  recorded: false,
  threshold: "first_flow",
  started_at: from,
  channels: [bed, fan],
  preferred: { id: fan.id, capability: fan.capability },
};
const open = { ...print, ended_at: null, outcome: null, recorded_at: null };
const latest: Sample = { quality: "measured", at, value: 0, target: 60 };
const stats = { count: 1, min: 0, max: 0, mean: 0 };
const graph: PrintGraph = {
  printer_id: print.printer_id,
  job_id: print.job_id,
  capability: bed.capability,
  channel: bed.id,
  unit: "celsius",
  from,
  to,
  as_of: to,
  latest,
  age_seconds: 60,
  stats,
  resolution_seconds: null,
  points: [latest],
  gaps: [],
};
const current = currentResource("atlas", "fan:Part & Aux");
const readings = graphResource(print, bed);

function context(request: RequestContext["request"]): RequestContext {
  return {
    request,
    signal: new AbortController().signal,
    session: { epoch: 1, access: { role: "user", profile: "reader", version: 1, printer_ids: [] } },
  };
}

function answer<T>(resource: Resource<T>, body: unknown) {
  return resource.read(context(async () => Response.json(body)));
}

test("live resources share the owner but isolate the exact series, attempt and channel", async () => {
  for (const resource of [current, readings]) {
    expect(resource.owner).toBe(printersOwner);
    expect(resource).toMatchObject({ oneVisit: true, reportRefreshing: true, pollWhileDisconnected: 5_000 });
  }
  expect(current.key).toEqual(["history", "atlas", "live", "current", "fan:Part & Aux"]);
  expect(readings.key).toEqual(["history", "atlas", "live", "graph", print.job_id, from, bed.capability, bed.id]);
  const paths: string[] = [];
  const api = context(async (path) => {
    paths.push(path);
    return Response.json(paths.length === 1 ? open : graph);
  });
  expect(await current.read(api)).toEqual(print);
  expect(await readings.read(api)).toEqual(graph);
  expect(paths).toEqual([
    "atlas/prints/current?series=fan%3APart%20%26%20Aux",
    `atlas/prints/${print.job_id}/graph?capability=temperature&channel=${bed.id}`,
  ]);
});

test("missing selection is empty, but a missing graph invalidates the exact attempt", async () => {
  const missing = context(async () => new Response(null, { status: 404 }));
  expect(await current.read(missing)).toBeNull();
  await expect(readings.read(missing)).rejects.toMatchObject({ kind: "changed" });
});

test("readers distinguish permission loss, budget refusal, transport failures and malformed bodies", async () => {
  for (const resource of [current, readings]) {
    for (const status of [401, 403, 422, 503]) {
      const kind = status === 503 ? "request" : status === 422 ? "budget" : "denied";
      const result = resource.read(context(async () => new Response(null, { status })));
      await expect(result).rejects.toBeInstanceOf(PrintReadError);
      await expect(result).rejects.toMatchObject({ kind });
    }
    const offline = context(() => Promise.reject(new TypeError("network")));
    await expect(resource.read(offline)).rejects.toMatchObject({ kind: "request" });
    await expect(resource.read(context(async () => new Response("{")))).rejects.toMatchObject({ kind: "invalid" });
  }
});

test("qualification and available channels are independent", async () => {
  const recorded = { ...open, threshold: "acceptance", recorded: true, recorded_at: from };
  expect(await answer(current, recorded)).toMatchObject({ recorded: true, preferred: print.preferred });
  const warming = { ...open, threshold: "completion", preferred: undefined, channels: [] };
  expect(await answer(current, warming)).toMatchObject({ recorded: false, preferred: null, channels: [] });
});

test.each([
  { printer_id: "another" },
  { job_id: "not-an-id" },
  { ended_at: at },
  { outcome: "succeeded" },
  { name: 0 },
  { name: "private/gear.gcode" },
  { printer_name: "x".repeat(129) },
  { recorded: true },
  { recorded_at: at },
  { recorded: true, recorded_at: before },
  { threshold: "unknown" },
  { threshold: "completion", recorded: true, recorded_at: at },
  { threshold: "acceptance", recorded: true, recorded_at: at },
  { started_at: "2026-02-29T00:00:00Z" },
  { started_at: "2026-05-02T10:00:00" },
  { started_at: "2026-05-02T10:00:00+24:00" },
  { started_at: "2026-05-02T10:00:00.0000000001Z" },
  { preferred: { id: print.job_id, capability: "temperature" } },
  { channels: [{ ...bed, label: false }] },
  { channels: [{ ...bed, id: "not-a-channel" }] },
  { channels: [{ ...fan, capability: "power" }] },
  { channels: [bed] },
  { channels: [fan, fan] },
])("rejects a malformed or mismatched open attempt: %j", async (change) => {
  await expect(answer(current, { ...open, ...change })).rejects.toMatchObject({ kind: "invalid" });
});

test("an oversized directory cannot silently truncate the pair lookup", async () => {
  const channels = Array.from({ length: 257 }, (_, i) => ({
    ...bed,
    id: `${bed.id.slice(0, -3)}${String(i).padStart(3, "0")}`,
  }));
  await expect(answer(current, { ...open, channels, preferred: null })).rejects.toMatchObject({ kind: "invalid" });
});

test("never asks for a channel outside this print's directory", async () => {
  const other = graphResource(print, { ...bed, id: print.job_id });
  const request = mock(async () => Response.json(graph));
  await expect(other.read(context(request))).rejects.toMatchObject({ kind: "invalid" });
  expect(request).not.toHaveBeenCalled();
});

const mean = { from, to: at, stats: { ...stats, count: 2 }, last_target: null, resolution_seconds: 60 };
const gap: Gap = { from, to: at, reason: "not_captured" };

test("compares instants at wire precision without rewriting offsets or sub-millisecond spans", async () => {
  const tiny: PrintGraph = {
    ...graph,
    from: "2026-05-02T11:00:00.000000001+01:00",
    points: [{ ...mean, to: "2026-05-02T10:01:00.000000001Z", resolution_seconds: null }],
    stats: mean.stats,
  };
  expect(await answer(readings, tiny)).toEqual(tiny);
});

test("keeps exact mean support, tied observations and outages without inventing values", async () => {
  const marker: Sample = { at, quality: "unavailable" };
  const mixed: PrintGraph = {
    ...graph,
    capability: fan.capability,
    unit: "percent",
    points: [mean, { at, quality: "estimated", value: 0, target: null }, marker],
    gaps: [{ from: at, to, reason: "outage" }],
    stats: mean.stats,
    resolution_seconds: 60,
    latest: marker,
  };
  expect(await answer(graphResource(print, fan), mixed)).toEqual(mixed);
  const empty = { ...graph, points: [], gaps: [gap], latest: null, age_seconds: null, stats: null };
  expect(await answer(readings, empty)).toEqual(empty);
});

test("an estimate without measurements has no measured summary", async () => {
  const estimate: Sample = { ...latest, quality: "estimated" };
  const only: PrintGraph = { ...graph, points: [estimate], latest: estimate, stats: null };
  expect(await answer(readings, only)).toEqual(only);
  await expect(answer(readings, { ...only, stats })).rejects.toMatchObject({ kind: "invalid" });
});

test("enforces the combined display budget, not separate point and gap limits", async () => {
  const points = Array.from({ length: 359 }, () => ({ ...latest, break_before: true }));
  const full = { ...graph, points, gaps: [gap], stats: { ...stats, count: 359 } };
  expect(await answer(readings, full)).toEqual(full);
  await expect(answer(readings, { ...full, points: [...points, latest] })).rejects.toMatchObject({ kind: "invalid" });
});

test.each([
  { printer_id: "another" },
  { job_id: bed.id },
  { channel: print.job_id },
  { capability: fan.capability },
  { unit: "percent" },
  { from: before },
  { to: from, as_of: from },
  { as_of: "2026-05-02T10:03:00Z" },
  { latest: { ...latest, at: before } },
  { latest: { ...latest, at: to } },
  { latest: null },
  { age_seconds: -1 },
  { age_seconds: null },
  { resolution_seconds: 0 },
  { stats: { ...stats, mean: 2 } },
  { stats: { ...stats, count: 0.5 } },
  { stats: { ...stats, count: 16_385 } },
  { points: [null] },
  { points: [{ ...latest, quality: "unavailable" }] },
  { points: [{ ...latest, quality: "unknown" }] },
  { points: [{ ...latest, break_before: 1 }] },
  { points: [{ ...latest, target: undefined }] },
  { points: [{ ...latest, at: to }] },
  { points: [{ ...latest, at: before }] },
  { points: [latest, { ...latest, at: from }] },
  { points: [{ ...mean, from: before }] },
  { points: [{ ...mean, to: from }] },
  { points: [{ ...mean, to: "2026-05-02T10:02:00.000000001Z" }] },
  { points: [{ ...mean, last_target: false }] },
  { points: [{ ...mean, resolution_seconds: -1 }] },
  { points: [{ ...mean, ...latest }] },
  { gaps: [null] },
  { gaps: [{ ...gap, from: before, at }] },
  { gaps: [{ ...gap, reason: "offline" }] },
  { gaps: [{ ...gap, from: before }] },
  { gaps: [{ ...gap, to: from }] },
  { gaps: [gap, gap] },
])("rejects a graph outside the selected scope or wire contract: %j", async (change) => {
  await expect(answer(readings, { ...graph, ...change })).rejects.toMatchObject({ kind: "invalid" });
});
