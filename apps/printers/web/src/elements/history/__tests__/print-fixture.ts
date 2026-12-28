import { fixture, historyReply } from "./fixture";

export const firstJob = "10000000-0000-4000-8000-000000000001";
export const nextJob = "10000000-0000-4000-8000-000000000002";
export const bed = { id: "20000000-0000-4000-8000-000000000001", capability: "temperature", label: "Bed" } as const;
export const fan = { id: "20000000-0000-4000-8000-000000000002", capability: "fan_speed", label: "Part fan" } as const;
export const start = "2026-12-08T10:04:00Z";
export const end = "2026-12-08T10:46:08Z";
const measured = { at: "2026-12-08T10:46:00Z", quality: "measured", value: 61, target: 65 };

export function selection(job = firstJob) {
  return {
    job_id: job,
    printer_id: "1",
    name: "Bracket",
    printer_name: "Atlas",
    started_at: start,
    ended_at: null,
    outcome: null,
    recorded: true,
    recorded_at: start,
    threshold: "acceptance",
    channels: [bed, fan],
    preferred: { id: bed.id, capability: bed.capability },
  };
}

export function graph(channel: typeof bed | typeof fan = bed, job = firstJob) {
  const speed = channel === fan;
  const latest = speed ? { ...measured, value: 0, target: null } : measured;
  const { value } = latest;
  return {
    printer_id: "1",
    job_id: job,
    channel: channel.id,
    capability: channel.capability,
    from: start,
    to: end,
    as_of: end,
    unit: speed ? "percent" : "celsius",
    points: [latest],
    latest,
    age_seconds: 8,
    stats: { count: 1, min: value, max: value, mean: value },
    resolution_seconds: null,
    gaps: [],
  };
}

export function live(
  respond: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined = () => undefined,
) {
  const host = fixture((url, init) => {
    const custom = respond(url, init);
    if (custom) return custom;
    if (url.pathname.endsWith("/current")) return Response.json(selection());
    if (url.pathname.endsWith("/graph"))
      return Response.json(graph(url.searchParams.get("channel") === fan.id ? fan : bed));
    return historyReply();
  });
  const view = host.mount({ printReadings: true });
  return { ...view, ...host };
}
