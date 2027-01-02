import type { Session } from "@prism3d/shared/runtime";
import type { Entry, Printer, PrintHours, Task } from "../api";

export const user: Session = {
  epoch: 1,
  access: { profile: "grace", role: "user", version: 2, printer_ids: ["atlas"] },
};
export const admin: Session = { epoch: 1, access: { profile: "grace", role: "admin", version: 2 } };
export const unavailableHours: PrintHours = {
  source: "unavailable",
  seconds: null,
  partial: false,
  resettable: false,
  reported_seconds: null,
  reported_at: null,
  baseline_seconds: null,
  baseline_at: null,
  baseline_by: null,
};
export const atlas: Printer = {
  id: "atlas",
  name: "Atlas",
  model: "Snapmaker U1",
  location: "Lab",
  print_hours: unavailableHours,
  recommendations: null,
};
export const entry: Entry = {
  id: "cleaned",
  printer_id: atlas.id,
  author_id: "grace",
  work: "Cleaned the sheet",
  performed_on: "2024-12-12",
  logged_at: "2024-12-20T10:00:00Z",
  part: null,
  note: null,
  task_id: null,
  part_used: null,
  can_correct: true,
};
export const calendarTask: Task = {
  id: "desiccant",
  printer_id: atlas.id,
  work: "Check desiccant",
  part: "AMS 2",
  interval_count: 1,
  interval_unit: "months",
  interval_hours: null,
  created_on: "2024-01-31",
  last_done_on: null,
  due_on: "2024-02-29",
  due_at_print_seconds: null,
  print_seconds_remaining: null,
  enabled: true,
  is_due: true,
  recommendation: null,
};
export const mockToday = "2024-03-01";
