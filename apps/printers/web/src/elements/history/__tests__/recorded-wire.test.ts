import { expect, mock, test } from "bun:test";
import type { RequestContext, Resource } from "@prism3d/shared/runtime";
import { printersOwner } from "../../../fleet-data/resources";
import { graphResource, PrintReadError } from "../print-data";
import {
  archiveResource,
  type PrintRun,
  pageResource,
  type RecordedPrint,
  recordedResource,
  retainedResource,
} from "../recorded-data";
import { fixture, SESSION, settle, status } from "./fixture";
import { bed, end, fan, firstJob, graph, nextJob, selection, start } from "./print-fixture";

const to = "2026-12-08T10:46:08.000000001Z";
const later = "2026-12-09T10:46:08Z";
const { channels, preferred, ...summary } = selection();
const active: PrintRun = { ...summary, threshold: "first_flow", recorded: true, recorded_at: end };
const closed: PrintRun = { ...active, ended_at: to, outcome: "interrupted" };
const print: RecordedPrint = { ...closed, channels, preferred: null };
const running: RecordedPrint = { ...print, ...active };
const selected = recordedResource(closed);
const retained = retainedResource(print, bed);
const archived = archiveResource(print, bed);
const page = pageResource(null);
const { printer_id, job_id, channel, capability, from } = graph();
const scope = { printer_id, job_id, channel, capability, from, to, unit: "celsius" } as const;
const saved = { ...scope, state: "verified", observations: [], session_gaps: [] } as const;
const gap = { from: start, to, reason: "capacity" };
const sample = { at: end, quality: "estimated", value: 0, target: null } as const;
const readings = { ...graph(), to, as_of: later, age_seconds: 86_408 };

function context(request: RequestContext["request"]): RequestContext {
  return { request, signal: new AbortController().signal, session: SESSION };
}

function answer<T>(resource: Resource<T>, body: unknown) {
  return resource.read(context(async () => Response.json(body)));
}

test("pages preserve the server's exact cursor, even across an empty page", async () => {
  const next = "9223372036854775807";
  const paths: string[] = [];
  const api = context(async (path) => {
    paths.push(path);
    return Response.json(paths.length === 1 ? { prints: [], next } : { prints: [active], next: null });
  });
  const first = await page.read(api);
  expect(first).toEqual({ prints: [], next });
  expect(await pageResource(first.next).read(api)).toEqual({ prints: [active], next: null });
  expect(paths).toEqual(["prints?limit=25", `prints?limit=25&before=${next}`]);
  expect(pageResource(next).key).not.toEqual(page.key);
});

test("keeps late flow, successful completion and acceptance distinct, without private fields", async () => {
  const prints: PrintRun[] = [
    { ...closed, recorded_at: later },
    { ...closed, job_id: nextJob, threshold: "completion", outcome: "succeeded", recorded_at: to },
    { ...closed, job_id: bed.id, threshold: "acceptance", recorded_at: start, outcome: "failed" },
  ];
  const rows = prints.map((row) => ({ ...row, storage: "private" }));
  expect(await answer(page, { prints: rows, next: "3" })).toEqual({ prints, next: "3" });
});

test.each([
  { prints: null, next: null },
  { prints: [active, active], next: null },
  {
    prints: Array.from({ length: 26 }, (_, i) => ({ ...active, job_id: firstJob.slice(0, -2) + (10 + i) })),
    next: null,
  },
  { prints: [], next: 2 },
  { prints: [], next: "0" },
  { prints: [], next: "9223372036854775808" },
  { prints: [], next: "4" },
  { prints: [], next: "5" },
])("rejects invalid or non-advancing pages: %j", async (body) => {
  await expect(answer(pageResource("4"), body)).rejects.toMatchObject({ kind: "invalid" });
});

test.each([
  { printer_id: "" },
  { printer_id: ".." },
  { job_id: "bad" },
  { name: "private\\Bracket" },
  { recorded: false, recorded_at: null },
  { recorded_at: null },
  { recorded_at: "2026-12-08T10:03:59.999999999Z" },
  { ended_at: start },
  { ended_at: null },
  { outcome: null },
  { outcome: "unknown" },
  { threshold: "completion", recorded_at: to },
  { threshold: "completion", outcome: "succeeded" },
])("refuses contradictory or provisional history: %j", async (change) => {
  const row = { ...closed, ...change };
  await expect(answer(page, { prints: [row], next: null })).rejects.toMatchObject({ kind: "invalid" });
  await expect(answer(selected, { ...row, channels: [] })).rejects.toMatchObject({ kind: "invalid" });
});

test("reopens only the requested job, allowing its first close and no channel substitution", async () => {
  const resource = recordedResource(active);
  const sensors = [{ ...bed, key: "private" }, fan];
  expect(await answer(resource, { ...closed, channels: sensors })).toEqual(print);
  expect(await answer(resource, { ...active, channels: [] })).toEqual({ ...running, channels: [] });
  for (const change of [
    { printer_id: "2" },
    { job_id: nextJob },
    { started_at: "2026-12-08T10:04:00.000000001Z" },
    { threshold: "acceptance", recorded_at: start },
    { recorded_at: to },
    { ended_at: end },
    { outcome: "failed" },
    { channels: [bed, bed] },
    active,
  ]) {
    await expect(answer(selected, { ...print, ...change })).rejects.toMatchObject({ kind: "invalid" });
  }
});

test("owner-relative reads escape the selected printer and do not follow current", async () => {
  const job = { ...print, printer_id: "a/b?c #d" };
  const body = { ...scope, printer_id: job.printer_id };
  const paths: string[] = [];
  const replies = [job, { ...readings, ...body }, { ...body, state: "pending" }, { prints: [], next: null }];
  const api = context(async (path) => {
    paths.push(path);
    return Response.json(replies.shift());
  });
  const exact = await recordedResource(job).read(api);
  await retainedResource(exact, bed).read(api);
  await archiveResource(exact, bed).read(api);
  await pageResource("1&limit=50").read(api);
  const path = `a%2Fb%3Fc%20%23d/prints/${firstJob}`;
  const query = `capability=temperature&channel=${bed.id}`;
  const cursor = "prints?limit=25&before=1%26limit%3D50";
  expect(paths).toEqual([path, `${path}/graph?${query}`, `${path}/archive?${query}`, cursor]);
});

test("visit keys isolate source, exact attempt, bounds and both channel dimensions", () => {
  const resources = [page, selected, archived, retained, graphResource(print, bed), retainedResource(running, bed)];
  for (const resource of resources) {
    expect(resource.owner).toBe(printersOwner);
    expect(resource.oneVisit).toBe(true);
    expect(resource.reportRefreshing).toBe(true);
  }
  expect(selected.pollWhileDisconnected).toBe(5_000);
  expect("pollWhileDisconnected" in archived).toBe(false);
  const keys = resources.map(({ key }) => key);
  for (const factory of [retainedResource, archiveResource]) {
    for (const change of [{ printer_id: "2" }, { job_id: nextJob }, { started_at: end }, { ended_at: later }]) {
      keys.push(factory({ ...print, ...change }, bed).key);
    }
    keys.push(factory(print, { ...bed, id: fan.id }).key, factory(print, { ...fan, id: bed.id }).key);
  }
  expect(new Set(keys.map((key) => JSON.stringify(key))).size).toBe(keys.length);
});

test("sample notices refresh retained readings but never read the archive", async () => {
  const requests: string[] = [];
  const { runtime, stream } = fixture(({ pathname }) => {
    const source = pathname.slice(pathname.lastIndexOf("/") + 1);
    requests.push(source);
    return Response.json(source === "archive" ? saved : readings);
  });
  const archive = runtime.watch(archived, () => {});
  const graph = runtime.watch(retained, () => {});
  await settle();
  stream().notice(["1"]);
  await settle();
  expect(requests).toEqual(["archive", "graph", "graph"]);
  graph.unsubscribe();
  archive.unsubscribe();
});

test("refuses active archives and channels outside the selected directory before reading", async () => {
  const request = mock(async () => Response.json(saved));
  const other = { ...bed, id: fan.id };
  const invalid = [archiveResource(running, bed), retainedResource(print, other), archiveResource(print, other)];
  for (const resource of invalid) {
    await expect(resource.read(context(request))).rejects.toMatchObject({ kind: "invalid" });
  }
  expect(request).not.toHaveBeenCalled();
});

test("a missing job invalidates the selection, not the fleet", async () => {
  await expect(page.read(context(async () => status(404)))).rejects.toMatchObject({ kind: "request" });
  for (const resource of [selected, retained, archived]) {
    const result = resource.read(context(async () => status(404)));
    await expect(result).rejects.toBeInstanceOf(PrintReadError);
    await expect(result).rejects.toMatchObject({ kind: "changed" });
    await expect(resource.read(context(async () => status(403)))).rejects.toMatchObject({ kind: "denied" });
  }
});

test("closed graphs end at the exact close, active graphs at as_of until a re-selection", async () => {
  const open = retainedResource(running, fan);
  expect(await answer(open, graph(fan))).toMatchObject({ channel: fan.id, unit: "percent", to: end });
  await expect(answer(open, { ...graph(fan), as_of: later })).rejects.toMatchObject({ kind: "changed" });
  expect(await answer(retained, readings)).toMatchObject({ ...scope, as_of: later, age_seconds: 86_408 });
  for (const change of [{ to: end }, { as_of: end }, { latest: { ...sample, at: to } }]) {
    await expect(answer(retained, { ...readings, ...change })).rejects.toMatchObject({ kind: "invalid" });
  }
});

test.each(["not_saved", "pending", "expired", "unavailable", "over_budget"])("authorized status: %s", async (state) => {
  expect(await answer(archived, { ...scope, state, object_id: "private" })).toEqual({ ...scope, state });
});

test("keeps verified delivery order, outage markers and overlapping session limitations", async () => {
  expect(await answer(archived, saved)).toEqual(saved);
  const observations = [sample, { at: start, quality: "unavailable" }, { ...sample, quality: "measured" }] as const;
  const reasons = ["capacity", "disabled", "interrupted", "sampled"] as const;
  const session_gaps = reasons.map((reason) => ({ ...gap, reason }));
  const body = { ...scope, state: "verified_partial", observations, session_gaps } as const;
  expect(await answer(archived, body)).toEqual(body);
});

test.each([
  { state: "expired" },
  { state: "verified_partial" },
  { state: "unknown", observations: undefined, session_gaps: undefined },
  { observations: null },
  { session_gaps: [gap] },
  { channel: fan.id },
  { unit: "percent" },
  { printer_id: "2" },
  { job_id: nextJob },
  { from: end },
  { to: end },
  { observations: [{ ...sample, at: to }] },
  { observations: [{ ...sample, quality: "unavailable" }] },
  { observations: [{ ...sample, object_id: "private" }] },
])("rejects invalid archive evidence or mismatched scope: %j", async (change) => {
  await expect(answer(archived, { ...saved, ...change })).rejects.toMatchObject({ kind: "invalid" });
});

test.each([{ reason: "outage" }, { to: later }, { from: to }, { to: start }])("invalid gap: %j", async (change) => {
  const body = { ...saved, state: "verified_partial", session_gaps: [{ ...gap, ...change }] };
  await expect(answer(archived, body)).rejects.toMatchObject({ kind: "invalid" });
});
