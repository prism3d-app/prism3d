import type { Access, Resource, Session } from "@prism3d/shared/runtime";
import type { Printer } from "./printers";

/** Observe session changes even when the enclosing card supplies the data instead of an API read. */
export const sessionResource: Resource<Session> = {
  owner: { id: "printers" },
  key: ["session"],
  read: async ({ session }) => session,
};

/** The current fleet only has observed jobs, not a verified queue owner. */
export function canOperate(access: Access, printer: Printer, localId = printer.id) {
  if (access.role === "admin") return true;
  return (
    access.role === "user" &&
    printer.status !== null &&
    printer.status !== "unavailable" &&
    ["standby", "complete", "cancelled", "error"].includes(printer.job_state ?? "") &&
    (access.printer_ids === null || access.printer_ids.includes(localId))
  );
}
