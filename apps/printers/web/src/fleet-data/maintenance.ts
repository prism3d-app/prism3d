import { type BrowserRuntime, type RequestContext, type Resource, ResourceController } from "@prism3d/shared/runtime";
import type { ReactiveControllerHost } from "lit";
import * as z from "zod/mini";
import type { FleetLayout } from "../settings/preferences";
import { CalendarRefresh } from "./calendar-refresh";
import { maintenanceDueKey, printersOwner } from "./resources";

const due = z.object({ counts: z.record(z.string(), z.int()) });
export type DueCounts = Readonly<Record<string, number>>;

export function maintenanceAccess({ session }: RequestContext) {
  const { profile, version } = session.access;
  return { "X-Prism3D-If-Maintenance-Access": `${profile}:${version}` };
}

export const maintenanceDue: Resource<DueCounts> = {
  owner: printersOwner,
  key: maintenanceDueKey,
  oneVisit: true,
  async read(context) {
    const response = await context.request("maintenance-due", { headers: maintenanceAccess(context) });
    if (!response.ok) throw new Error("Maintenance reminders unavailable");
    return due.parse(await response.json()).counts;
  },
};

export class DueReminders extends ResourceController<DueCounts> {
  private active = false;

  constructor(host: ReactiveControllerHost & HTMLElement) {
    super(host);
    new CalendarRefresh(host, () => this.retry());
  }

  bind(runtime: BrowserRuntime, localPrinterCount: number, layout: FleetLayout) {
    const active = localPrinterCount > 0 && layout !== "cameras";
    if (this.active === active) return;
    this.active = active;
    this.use(runtime, active ? maintenanceDue : undefined);
  }

  get counts() {
    return this.value?.status === "ready" ? this.value.data : undefined;
  }
}

export function maintenancePath(printer?: string) {
  const path = "/printers/maintenance";
  return printer ? `${path}?printer=${encodeURIComponent(printer)}` : path;
}
