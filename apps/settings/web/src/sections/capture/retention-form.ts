import type { Edit, ProfileId } from "./api";
import type { Draft } from "./draft";
import {
  type BufferBounds,
  bufferError,
  bufferLabel,
  DAY,
  type Graph,
  graphError,
  graphLabel,
  HOUR,
  MINUTE,
  type RetentionOptions,
  type RetentionRule,
} from "./retention";

interface TierInput {
  readonly age: string;
  readonly interval: string;
}

export interface GraphForm {
  readonly kind: "graph";
  readonly seconds: boolean;
  readonly tiers: readonly TierInput[];
  readonly expiry: string | null;
}

interface BufferForm {
  readonly kind: "pre_event";
  readonly seconds: boolean;
  readonly window: string;
  readonly records: string;
}

export type Form = GraphForm | BufferForm;
export type Panel = Form["kind"];

function lookup(edit: Edit, id: ProfileId | null) {
  return edit.retention.find(({ target }) =>
    target === "workshop" ? id === null : "profile" in target && target.profile === id,
  );
}

function summary(panel: Panel, rule?: RetentionRule) {
  if (panel === "graph") return rule?.graph && graphLabel(rule.graph);
  return rule?.pre_event && bufferLabel(rule.pre_event);
}

export function setting(panel: Panel, edit: Edit, id: ProfileId | null) {
  const local = summary(panel, lookup(edit, id));
  if (local) return local;
  if (id === null) return "Release defaults";
  return `Inherit · Workshop defaults · ${summary(panel, lookup(edit, null)) ?? "Release defaults"}`;
}

export function start(panel: Panel, draft: Draft) {
  const local = lookup(draft.base, draft.id);
  const rule = local?.[panel] ? local : lookup(draft.base, null);
  const initial = panel === "graph" ? history(rule?.graph) : buffer(rule?.pre_event);
  return { form: changeUnits(initial) ?? initial, custom: Boolean(local?.[panel]) };
}

function history(graph?: Graph): GraphForm {
  return {
    kind: "graph",
    seconds: true,
    tiers: graph?.tiers.map((tier) => ({ age: String(tier.after_seconds), interval: String(tier.bucket_seconds) })) ?? [
      { age: "", interval: "" },
    ],
    expiry: graph?.retain_seconds === null ? null : String(graph?.retain_seconds ?? ""),
  };
}

function buffer(bounds?: BufferBounds): BufferForm {
  return {
    kind: "pre_event",
    seconds: true,
    window: String(bounds?.seconds ?? ""),
    records: String(bounds?.max_records ?? ""),
  };
}

function whole(value: string) {
  const number = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(number) ? number : Number.NaN;
}

// Never round a server value or reinterpret a partially typed number.
export function changeUnits(form: Form): Form | null {
  const seconds = !form.seconds;
  let exact = true;
  const convert = (value: string, unit: number) => {
    if (value === "") return value;
    const converted = seconds ? whole(value) * unit : whole(value) / unit;
    if (!Number.isSafeInteger(converted)) exact = false;
    return String(converted);
  };
  if (form.kind === "pre_event") {
    const window = convert(form.window, MINUTE);
    return exact ? { ...form, seconds, window } : null;
  }
  const tiers = form.tiers.map((tier) => ({
    age: convert(tier.age, HOUR),
    interval: convert(tier.interval, MINUTE),
  }));
  const expiry = form.expiry === null ? null : convert(form.expiry, DAY);
  return exact ? { ...form, seconds, tiers, expiry } : null;
}

function graphValue(form: GraphForm): Graph {
  return {
    tiers: form.tiers.map((tier) => ({
      after_seconds: whole(tier.age) * (form.seconds ? 1 : HOUR),
      bucket_seconds: whole(tier.interval) * (form.seconds ? 1 : MINUTE),
    })),
    retain_seconds: form.expiry === null ? null : whole(form.expiry) * (form.seconds ? 1 : DAY),
  };
}

function bufferValue(form: BufferForm): BufferBounds {
  return { seconds: whole(form.window) * (form.seconds ? 1 : MINUTE), max_records: whole(form.records) };
}

function sameGraph(a: Graph | undefined, b: Graph | undefined) {
  if (!a || !b) return a === b;
  return (
    a.retain_seconds === b.retain_seconds &&
    a.tiers.length === b.tiers.length &&
    a.tiers.every((tier, i) => {
      const next = b.tiers[i];
      return next && tier.after_seconds === next.after_seconds && tier.bucket_seconds === next.bucket_seconds;
    })
  );
}

export function changes(draft: Draft, form: Form, custom: boolean, options: RetentionOptions) {
  const previous = lookup(draft.base, draft.id);
  if (form.kind === "graph") {
    const graph = custom ? graphValue(form) : undefined;
    return {
      unchanged: sameGraph(graph, previous?.graph),
      error: graph && graphError(graph, options),
      retention: () => replace(draft, previous, graph, previous?.pre_event),
    };
  }
  const bounds = custom ? bufferValue(form) : undefined;
  const saved = previous?.pre_event;
  return {
    unchanged: bounds?.seconds === saved?.seconds && bounds?.max_records === saved?.max_records,
    error: bounds && bufferError(bounds, options),
    retention: () => replace(draft, previous, previous?.graph, bounds),
  };
}

function replace(draft: Draft, previous?: RetentionRule, graph?: Graph, bounds?: BufferBounds) {
  // Keep the other purpose and the wire order, including inactive device and series rules.
  const target = draft.id === null ? "workshop" : { profile: draft.id };
  const retention = [...draft.base.retention];
  const index = previous ? retention.indexOf(previous) : retention.length;
  if (graph) retention[index] = bounds ? { target, graph, pre_event: bounds } : { target, graph };
  else if (bounds) retention[index] = { target, pre_event: bounds };
  else retention.splice(index, 1);
  return retention;
}
