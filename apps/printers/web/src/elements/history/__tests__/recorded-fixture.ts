import { fireEvent } from "@testing-library/dom";
import { fixture, status } from "./fixture";
import { bed, end, fan, firstJob, graph, nextJob, selection } from "./print-fixture";

export const first = "Atlas · Run 00000001";
export const second = "Atlas · Run 00000002";

export function run(job = firstJob) {
  const { printer_id, printer_name, job_id, name, recorded_at, threshold, recorded, started_at } = selection(job);
  return {
    printer_id,
    printer_name,
    job_id,
    name,
    recorded_at,
    threshold,
    recorded,
    started_at,
    ended_at: end,
    outcome: job === firstJob ? "failed" : "interrupted",
  };
}

export function archive(channel: typeof bed | typeof fan = bed, job = firstJob) {
  const { printer_id, job_id, from, to, capability, unit, points } = graph(channel, job);
  return {
    printer_id,
    job_id,
    channel: channel.id,
    from,
    to,
    capability,
    unit,
    state: "verified",
    observations: points,
    session_gaps: [],
  };
}

export function recorded(answer?: (url: URL, init: RequestInit) => Response | Promise<Response> | undefined) {
  const host = fixture((url, init) => {
    const custom = answer?.(url, init);
    if (custom) return custom;
    if (url.pathname === "/api/printers/prints") return Response.json({ prints: [run(), run(nextJob)], next: null });
    const job = [firstJob, nextJob].find((id) => url.pathname.startsWith(`/api/printers/1/prints/${id}`));
    if (!job) return status(404);
    if (url.pathname.endsWith(job)) return Response.json({ ...run(job), channels: [bed, fan] });
    const channel = [bed, fan].find(
      (c) => url.searchParams.get("channel") === c.id && url.searchParams.get("capability") === c.capability,
    );
    if (!channel) return status(404);
    if (url.pathname.endsWith("/archive")) return Response.json(archive(channel, job));
    if (url.pathname.endsWith("/graph"))
      return Response.json({ ...graph(channel, job), as_of: "2026-12-09T10:46:08Z", age_seconds: 86408 });
    return status(404);
  });
  const view = host.mount({ recorded: true });
  const { screen } = view;
  const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
  async function choose(name: string) {
    const entry = await screen.findByRole<HTMLButtonElement>("button", { name });
    entry.focus();
    fireEvent.click(entry);
    await view.panel.updateComplete;
  }
  const detail = () => screen.getByRole("region", { name: "Recorded print" });
  return { ...host, ...view, button, choose, detail };
}
