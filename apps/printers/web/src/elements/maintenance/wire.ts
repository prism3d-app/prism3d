import * as z from "zod/mini";

export const INTERVAL_MIN = 1;
export const INTERVAL_STEP = 0.5;
export const MAX_CALENDAR_INTERVAL = 999;
export const MAX_HOUR_INTERVAL = 9_999;

function interval(max: number) {
  return z.number().check(z.minimum(INTERVAL_MIN), z.maximum(max), z.multipleOf(INTERVAL_STEP));
}

export const calendarInterval = interval(MAX_CALENDAR_INTERVAL);
export const hourInterval = interval(MAX_HOUR_INTERVAL);
const calendarUnits = ["days", "weeks", "months", "years"] as const;
export const calendarUnit = z.enum(calendarUnits);

const printHours = z.object({
  seconds: z.nullable(z.number()),
  source: z.enum(["reported", "manual", "observed", "unavailable"]),
  partial: z.boolean(),
  resettable: z.boolean(),
  reported_seconds: z.nullable(z.number()),
  reported_at: z.nullable(z.iso.datetime({ offset: true })),
  baseline_seconds: z.nullable(z.number()),
  baseline_at: z.nullable(z.iso.datetime({ offset: true })),
  baseline_by: z.nullable(z.string()),
});
const printer = z.object({
  id: z.string(),
  name: z.string(),
  model: z.nullable(z.string()),
  location: z.nullable(z.string()),
  print_hours: printHours,
  recommendations: z.nullable(z.object({ enabled: z.boolean(), needs_hours: z.boolean() })),
});
const entryFields = {
  work: z.string(),
  performed_on: z.iso.date(),
  part: z.nullable(z.string()),
  note: z.nullable(z.string()),
};
const partUse = z.object({
  part_id: z.string(),
  name: z.string(),
  unit: z.nullable(z.string()),
  deducted: z.boolean(),
});
const entry = z.object({
  ...entryFields,
  id: z.string(),
  printer_id: z.string(),
  author_id: z.string(),
  logged_at: z.iso.datetime({ offset: true }),
  task_id: z.nullable(z.string()),
  part_used: z.nullable(partUse),
  can_correct: z.boolean(),
});
const taskFields = {
  work: z.string(),
  part: z.nullable(z.string()),
  interval_count: z.nullable(calendarInterval),
  interval_unit: z.nullable(calendarUnit),
  interval_hours: z.nullable(hourInterval),
};
const recommendation = z.object({
  maker: z.string(),
  source_url: z.httpUrl(),
  min: z.number(),
  max: z.number(),
  unit: z.enum([...calendarUnits, "hours"]),
  uses_default: z.boolean(),
  paused: z.boolean(),
});
const task = z.object({
  ...taskFields,
  id: z.string(),
  printer_id: z.string(),
  created_on: z.iso.date(),
  last_done_on: z.nullable(z.iso.date()),
  due_on: z.nullable(z.iso.date()),
  due_at_print_seconds: z.nullable(z.number()),
  print_seconds_remaining: z.nullable(z.number()),
  is_due: z.boolean(),
  enabled: z.boolean(),
  recommendation: z.nullable(recommendation),
});
export const logSchema = z.object({
  printers: z.array(printer),
  entries: z.array(entry),
  tasks: z.array(task),
  today: z.iso.date(),
});

export type Printer = Readonly<z.infer<typeof printer>>;
export type PrintHours = Readonly<z.infer<typeof printHours>>;
export type Entry = Readonly<z.infer<typeof entry>>;
export type PartUse = Readonly<z.infer<typeof partUse>>;
export type Draft = Pick<Entry, keyof typeof entryFields>;
export type Task = Readonly<z.infer<typeof task>>;
export type TaskDraft = Pick<Task, keyof typeof taskFields>;
export type Recommendation = Readonly<z.infer<typeof recommendation>>;

export interface Log {
  readonly printers: readonly Printer[];
  readonly entries: readonly Entry[];
  readonly tasks: readonly Task[];
  readonly today: string;
}
