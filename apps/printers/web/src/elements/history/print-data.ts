import type { RequestContext, Resource } from "@prism3d/shared/runtime";
import { printersOwner } from "../../fleet-data/resources";
import type { Policy } from "../../settings/preferences";
import { hasChannel, PrintReadError, readGraph, readSelection } from "./print-wire";

export { PrintReadError };

export interface Channel {
  readonly id: string;
  readonly capability: "temperature" | "fan_speed";
  readonly label: string | null;
}

export interface PrintSelection {
  readonly printer_id: string;
  readonly job_id: string;
  readonly printer_name: string | null;
  readonly name: string | null;
  readonly started_at: string;
  readonly recorded: boolean;
  readonly threshold: Policy["threshold"];
  readonly channels: readonly Channel[];
  readonly preferred: Pick<Channel, "id" | "capability"> | null;
}

export interface Stats {
  readonly count: number;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
}

export type Sample =
  | { readonly at: string; readonly quality: "unavailable" }
  | {
      readonly at: string;
      readonly quality: "measured" | "estimated";
      readonly value: number;
      readonly target: number | null;
    };

interface Interval {
  readonly from: string;
  readonly to: string;
}

interface Mean extends Interval {
  readonly stats: Stats;
  readonly last_target: number | null;
  readonly resolution_seconds: number | null;
}

export type PrintPoint = (Sample | Mean) & { readonly break_before?: boolean };

export interface Gap extends Interval {
  readonly reason: "outage" | "not_captured" | "expired" | "unknown";
}

export interface PrintGraph extends Interval {
  readonly printer_id: string;
  readonly job_id: string;
  readonly capability: Channel["capability"];
  readonly channel: string;
  readonly unit: "celsius" | "percent";
  readonly as_of: string;
  readonly latest: Sample | null;
  readonly age_seconds: number | null;
  readonly stats: Stats | null;
  readonly resolution_seconds: number | null;
  readonly points: readonly PrintPoint[];
  readonly gaps: readonly Gap[];
}

// A visit owns its private answers. The runtime supplies cancellation, session scope and the change stream.
const LIVE = {
  owner: printersOwner,
  oneVisit: true,
  reportRefreshing: true,
  pollWhileDisconnected: 5_000,
};

async function get({ request }: RequestContext, path: string): Promise<unknown> {
  let response: Response;
  try {
    response = await request(path, { headers: { Accept: "application/json" } });
  } catch {
    throw new PrintReadError("request");
  }
  if (response.status === 401 || response.status === 403) throw new PrintReadError("denied");
  if (response.status === 404) return undefined;
  if (response.status === 422) throw new PrintReadError("budget");
  if (!response.ok) throw new PrintReadError("request");
  try {
    return await response.json();
  } catch {
    throw new PrintReadError("invalid");
  }
}

export function currentResource(printerId: string, series: string): Resource<PrintSelection | null> {
  return {
    ...LIVE,
    key: ["history", printerId, "live", "current", series],
    async read(context) {
      const path = `${encodeURIComponent(printerId)}/prints/current?series=${encodeURIComponent(series)}`;
      const value = await get(context, path);
      return value === undefined ? null : readSelection(value, printerId);
    },
  };
}

export function graphResource(print: PrintSelection, channel: Channel): Resource<PrintGraph> {
  const { printer_id, job_id, started_at } = print;
  const { capability, id } = channel;
  return {
    ...LIVE,
    key: ["history", printer_id, "live", "graph", job_id, started_at, capability, id],
    async read(context) {
      if (!hasChannel(print.channels, channel)) throw new PrintReadError("invalid");
      const path = `${encodeURIComponent(printer_id)}/prints/${encodeURIComponent(job_id)}/graph`;
      const value = await get(context, `${path}?${new URLSearchParams({ capability, channel: id })}`);
      if (value === undefined) throw new PrintReadError("changed");
      return readGraph(value, print, channel);
    },
  };
}
