import * as z from "zod/mini";

// Serde's externally tagged automations_v1 values. Reject ambiguous variants,
// and project away private fields before keeping any server answer.
const id = z.guid();
const time = z.iso.datetime();
const problem = z.enum(["Missing", "Revoked", "CaptureDisabled", "Insufficient", "Gap", "Unavailable", "JournalFull"]);
const metric = z.enum(["HumidityPercent", "Celsius", "Watts", "KilowattHours"]);
const outcome = z.enum(["Finished", "Failed", "Stopped"]);
const resource = z.union([z.strictObject({ Printer: id }), z.strictObject({ Location: id })]);
const reading = { resource, binding: id, metric };
const threshold = z.object({ above: z.number(), sustained: z.object({ secs: z.int(), nanos: z.int() }) });
const trigger = z.union([
  z.strictObject({ DryingCompleted: z.object({ place: id }) }),
  z.strictObject({ Job: z.object({ machine: id, outcome: z.nullable(outcome) }) }),
  z.strictObject({ Reading: z.object({ ...reading, threshold: z.nullable(threshold) }) }),
]);
const notify = z.object({ id, revision: id });
const rule = z.object({
  trigger,
  condition: z.nullable(z.object({ ...reading, above: z.number() })),
  notify,
  mode: z.enum(["Enabled", "Disabled"]),
});
const entry = z.object({
  name: z.string(),
  status: z.object({ id, revision: id, rule, problem: z.nullable(problem), deadline: z.nullable(time) }),
});
function choices<T extends z.ZodMiniType>(value: T) {
  return z.array(z.object({ value, label: z.string(), problem: z.nullable(problem) }));
}
export const list = z.object({
  List: z.object({
    choices: z.object({
      jobs: choices(id),
      drying: choices(id),
      readings: choices(z.object(reading)),
      destinations: choices(notify),
    }),
    rules: z.array(entry),
  }),
});
const fact = z.object({
  id,
  revision: z.int(),
  at: time,
  evidence: z.union([
    z.literal(["DryingCompleted", "Unknown"]),
    z.strictObject({ Measured: z.number() }),
    z.strictObject({ Job: outcome }),
  ]),
});
const condition = z.union([
  z.literal("Missing"),
  z.strictObject({ Passed: fact }),
  z.strictObject({ NotAbove: fact }),
  z.strictObject({ Stale: fact }),
  z.strictObject({ Estimated: fact }),
  z.strictObject({ Unavailable: fact }),
]);
const skip = z.enum([
  "ConditionFalse",
  "Unknown",
  "Waiting",
  "Interrupted",
  "AlreadyEvaluated",
  "AlreadyNotified",
  "Correction",
]);
const evaluation = z.object({
  fact,
  since: z.nullable(time),
  condition: z.nullable(condition),
  decision: z.union([z.literal("Notify"), z.strictObject({ Skip: skip })]),
});
const run = z.object({
  revision: id,
  rule,
  evaluated_at: time,
  evaluation,
  delivery: z.nullable(z.object({ outcome: z.enum(["Delivered", "Failed", "Uncertain"]) })),
});
const explanation = z.union([
  z.literal("Restricted"),
  z.strictObject({ Visible: z.object({ name: z.string(), run }) }),
]);
export const history = z.object({ History: z.array(explanation) });
export const preview = z.union([z.literal("PreviewUnavailable"), z.object({ Preview: z.array(evaluation) })]);
export const valid = z.literal("Valid");
export const changed = z.literal("Changed");
export const refusal = z.object({ code: z.union([problem, z.literal(["Conflict", "Invalid", "Limit"])]) });

export type Failure = z.infer<typeof refusal>["code"] | "Forbidden" | "Unregistered";
export type Workshop = z.infer<typeof list>["List"];
export type Choices = Workshop["choices"];
export type Entry = z.infer<typeof entry>;
export type Rule = z.infer<typeof rule>;
export type Reading = Choices["readings"][number]["value"];
export type Evaluation = z.infer<typeof evaluation>;
export type Explanation = z.infer<typeof explanation>;
export type Run = z.infer<typeof run>;
export type JobResult = z.infer<typeof outcome>;

interface Version {
  readonly id: string;
  readonly expected: string;
}
export interface Draft {
  readonly id: string;
  readonly expected: string | null;
  readonly name: string;
  readonly rule: Rule;
}
export type Command = { Save: Draft } | { SetMode: Version & { mode: Rule["mode"] } } | { Delete: Version };
