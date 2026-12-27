import type { Edit } from "./api";
import {
  type ArchiveOptions,
  type ArchiveRule,
  applicable,
  type Outcome,
  type Policy,
  type Reading,
  readingKey,
  samePolicy,
} from "./archives";
import { deviceKey, type Target } from "./channels";
import { type Draft, proposal } from "./draft";
import { type Preview, targetKey } from "./preview";

interface Selection {
  readonly channels: readonly Reading[];
  readonly outcomes: readonly Outcome[];
}

interface Limits extends Selection {
  readonly policy: Policy | undefined;
  readonly days: string;
  readonly indefinite: boolean;
  readonly count: string;
}

export interface ArchiveContext {
  readonly draft: Draft & { readonly id: string };
  readonly options: ArchiveOptions;
}

export interface ArchiveEditor extends ArchiveContext {
  readonly kind: "archive";
  readonly target: Target;
  readonly previous: ArchiveRule | undefined;
  readonly limits: Limits;
  readonly repairs: ReadonlyMap<ArchiveRule, Policy | null>;
  readonly error: keyof typeof errors | null;
}

export interface ArchivePicker extends Selection {
  readonly kind: "archive-pick";
  readonly editor: ArchiveEditor;
  readonly field: "policy" | "channels" | "outcomes";
}

export const errors = {
  outcomes: "Choose at least one eligible outcome.",
  channels: "Choose available readings within the channel limit. Remove any old bindings first.",
  policy: "Choose an authorized Storage policy. An unavailable policy cannot be replaced automatically.",
  unresolved: "Resolve each other unavailable policy before reviewing the complete selection.",
  days: "Enter a whole number of days within the limit, or choose no automatic expiry.",
  count: "Enter a positive whole reading count within the session limit.",
};

export function targets({ draft, options }: ArchiveContext) {
  const saved = draft.base.archives ?? [];
  const available = new Map<string, Target>();
  for (const { target, channel } of options.channels) {
    if (applicable(target, channel)) available.set(targetKey(target), target);
  }
  // Never let a different profile take over an existing selection.
  for (const rule of saved) {
    if (rule.profile === draft.id) available.set(targetKey(rule.target), rule.target);
    else available.delete(targetKey(rule.target));
  }
  return [...available.values()];
}

export function ruleFor(edit: Edit, target: Target) {
  return edit.archives?.find((rule) => targetKey(rule.target) === targetKey(target));
}

export function startArchive({ draft, options }: ArchiveContext, target: Target): ArchiveEditor {
  const previous = ruleFor(draft.base, target);
  return {
    kind: "archive",
    draft,
    options,
    target,
    previous,
    repairs: new Map(),
    error: null,
    limits: {
      channels: previous?.channels ?? [],
      outcomes: previous?.outcomes ?? [],
      policy: previous?.policy,
      days: previous?.retention_days?.toString() ?? "",
      indefinite: previous?.retention_days === null,
      count: previous?.max_records.toString() ?? "",
    },
  };
}

export function eligibleReadings({ options, target }: Pick<ArchiveEditor, "target" | "options">) {
  const readings = new Map<string, Reading>();
  for (const row of options.channels) {
    if (targetKey(row.target) === targetKey(target) && applicable(target, row.channel)) {
      readings.set(readingKey(row.channel), row.channel);
    }
  }
  return readings;
}

export function permitted(options: ArchiveOptions, ref?: Policy) {
  return ref && options.policies.find(({ policy }) => samePolicy(policy, ref));
}

// Storage verifies the full list in one transaction. A withdrawn approval
// can invalidate several targets, even across profiles.
export function otherWithdrawals({ draft, previous, options }: ArchiveEditor) {
  return (draft.base.archives ?? []).filter((rule) => rule !== previous && !permitted(options, rule.policy));
}

function resolvedRules(page: ArchiveEditor) {
  return (page.draft.base.archives ?? []).flatMap((rule) => {
    const policy = page.repairs.get(rule);
    if (policy === null) return [];
    return [policy ? { ...rule, policy } : rule];
  });
}

function within(value: string, max: number) {
  return /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= max;
}

function validReadings(editor: ArchiveEditor) {
  const { channels } = editor.limits;
  const available = eligibleReadings(editor);
  const seen = new Set<string>();
  for (const item of channels) {
    // Two binding revisions of a single series cannot cover one session.
    const key = JSON.stringify([deviceKey(item), item.capability, item.channel]);
    if (!available.has(readingKey(item)) || seen.has(key)) return false;
    seen.add(key);
  }
  return channels.length > 0 && channels.length <= editor.options.max_channels;
}

function archiveChoice(editor: ArchiveEditor): ArchiveRule | keyof typeof errors {
  const { draft, options, target, limits } = editor;
  if (!limits.outcomes.length) return "outcomes";
  if (!validReadings(editor)) return "channels";
  const choice = permitted(options, limits.policy);
  if (!choice) return "policy";
  if (!limits.indefinite && !within(limits.days, options.max_retention_days)) return "days";
  if (!within(limits.count, options.max_records)) return "count";
  return {
    profile: draft.id,
    target,
    channels: limits.channels,
    outcomes: limits.outcomes,
    policy: choice.policy,
    max_records: Number(limits.count),
    retention_days: limits.indefinite ? null : Number(limits.days),
  };
}

export function archiveEdit(editor: ArchiveEditor, remove: boolean): Edit | keyof typeof errors {
  const { draft, previous } = editor;
  const edit = proposal(draft);
  if (otherWithdrawals(editor).some((rule) => !editor.repairs.has(rule))) return "unresolved";
  const current = resolvedRules(editor);
  if (remove) return { ...edit, archives: current.filter((row) => row !== previous) };
  const rule = archiveChoice(editor);
  if (typeof rule === "string") return rule;
  return {
    ...edit,
    archives: previous ? current.map((item) => (item === previous ? rule : item)) : [...current, rule],
  };
}

function sameReadings(left: readonly Reading[], right: readonly Reading[]) {
  return (
    left.length === right.length &&
    left.every((channel, i) => {
      const other = right[i];
      return other && readingKey(channel) === readingKey(other);
    })
  );
}

function sameRule(a: ArchiveRule, b: ArchiveRule | undefined) {
  return (
    b &&
    a.profile === b.profile &&
    targetKey(a.target) === targetKey(b.target) &&
    samePolicy(a.policy, b.policy) &&
    a.retention_days === b.retention_days &&
    a.max_records === b.max_records &&
    a.outcomes.join() === b.outcomes.join() &&
    sameReadings(a.channels, b.channels)
  );
}

function sameRules(left: readonly ArchiveRule[], right: readonly ArchiveRule[]) {
  return left.length === right.length && left.every((rule, i) => sameRule(rule, right[i]));
}

export function unchangedArchive(editor: ArchiveEditor) {
  const rule = archiveChoice(editor);
  return !editor.repairs.size && typeof rule !== "string" && !!sameRule(rule, editor.previous);
}

// A changed rule needs the owner's acknowledgement even if sampling stays unchanged.
export function matchesArchives(base: Edit, edit: Edit, preview: Preview) {
  const before = base.archives ?? [];
  const after = edit.archives ?? [];
  return preview.archives
    ? sameRules(before, preview.archives.before) && sameRules(after, preview.archives.after)
    : sameRules(before, after);
}
