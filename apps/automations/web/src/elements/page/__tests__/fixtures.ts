import type { Choices, Entry, Evaluation, Explanation, Rule, Run } from "../../../contract";

export const dryer = "00000000-0000-4000-8000-000000000001";
export const shelf = {
  resource: { Location: "00000000-0000-4000-8000-000000000002" },
  binding: "00000000-0000-4000-8000-000000000003",
  metric: "HumidityPercent",
} as const;
export const power = {
  resource: { Location: dryer },
  binding: "00000000-0000-4000-8000-000000000004",
  metric: "Watts",
} as const;
export const notify = {
  id: "00000000-0000-4000-8000-000000000005",
  revision: "00000000-0000-4000-8000-000000000006",
};
export const machine = "00000000-0000-4000-8000-000000000007";
export const choices: Choices = {
  jobs: [{ label: "Atlas", value: machine, problem: null }],
  drying: [{ label: "Sunlu dryer", value: dryer, problem: null }],
  readings: [
    { label: "Dry storage shelf humidity", value: shelf, problem: null },
    { label: "Bench meter", value: power, problem: null },
  ],
  destinations: [{ label: "Workshop alerts", value: notify, problem: null }],
};
export const combined: Rule = {
  trigger: { DryingCompleted: { place: dryer } },
  condition: { ...shelf, above: 30 },
  mode: "Disabled",
  notify,
};
export const highPower: Rule = {
  trigger: { Reading: { ...power, threshold: { above: 50, sustained: { secs: 300, nanos: 0 } } } },
  condition: null,
  mode: "Disabled",
  notify,
};
export const id = "00000000-0000-4000-8000-000000000008";
export const revision = "00000000-0000-4000-8000-000000000009";
export const entry: Entry = {
  name: "Drying complete",
  status: { id, revision, rule: combined, problem: null, deadline: null },
};
export const measured = {
  id: "00000000-0000-4000-8000-000000000010",
  revision: 1,
  at: "2026-04-18T14:31:40Z",
  evidence: { Measured: 42 },
};
export const passed: Evaluation = {
  fact: {
    id: "00000000-0000-4000-8000-000000000011",
    revision: 1,
    at: "2026-04-18T14:32:00Z",
    evidence: "DryingCompleted",
  },
  since: null,
  condition: { Passed: measured },
  decision: "Notify",
};
export const run: Run = {
  revision,
  rule: { ...combined, mode: "Enabled" },
  evaluated_at: "2026-04-18T15:00:00Z",
  evaluation: passed,
  delivery: { outcome: "Delivered" },
};
export const history: Explanation[] = [
  { Visible: { name: entry.name, run } },
  {
    Visible: {
      name: "High power",
      run: {
        ...run,
        rule: { ...highPower, mode: "Enabled" },
        evaluation: { fact: measured, since: measured.at, condition: null, decision: { Skip: "Interrupted" } },
        delivery: null,
      },
    },
  },
  "Restricted",
];
