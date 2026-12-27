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

export function startArchive({ draft, options }: ArchiveContext, target: Target): ArchiveEditor {
  const previous = draft.base.archives?.find((rule) => targetKey(rule.target) === targetKey(target));
  return {
    kind: "archive",
    draft,
    options,
    target,
    previous,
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

export function eligibleReadings({ options, target }: ArchiveEditor) {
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

export function archiveEdit(editor: ArchiveEditor, remove: boolean): Edit | keyof typeof errors {
  const { draft, options, target, previous, limits } = editor;
  const edit = proposal(draft);
  const current = edit.archives ?? [];
  if (remove) return { ...edit, archives: current.filter((row) => row !== previous) };
  if (!limits.outcomes.length) return "outcomes";
  if (!validReadings(editor)) return "channels";
  const choice = permitted(options, limits.policy);
  if (!choice) return "policy";
  if (!limits.indefinite && !within(limits.days, options.max_retention_days)) return "days";
  if (!within(limits.count, options.max_records)) return "count";
  const rule: ArchiveRule = {
    profile: draft.id,
    target,
    channels: limits.channels,
    outcomes: limits.outcomes,
    policy: choice.policy,
    max_records: Number(limits.count),
    retention_days: limits.indefinite ? null : Number(limits.days),
  };
  return {
    ...edit,
    archives: previous ? current.map((item) => (item === previous ? rule : item)) : [...current, rule],
  };
}

function sameRules(left: readonly ArchiveRule[], right: readonly ArchiveRule[]) {
  return (
    left.length === right.length &&
    left.every((a, i) => {
      const b = right[i];
      return (
        b &&
        a.profile === b.profile &&
        targetKey(a.target) === targetKey(b.target) &&
        samePolicy(a.policy, b.policy) &&
        a.retention_days === b.retention_days &&
        a.max_records === b.max_records &&
        a.outcomes.join() === b.outcomes.join() &&
        a.channels.length === b.channels.length &&
        a.channels.every((channel, i) => {
          const other = b.channels[i];
          return other && readingKey(channel) === readingKey(other);
        })
      );
    })
  );
}

// A changed rule needs the owner's acknowledgement even if sampling stays unchanged.
export function matchesArchives(base: Edit, edit: Edit, preview: Preview) {
  const before = base.archives ?? [];
  const after = edit.archives ?? [];
  return preview.archives
    ? sameRules(before, preview.archives.before) && sameRules(after, preview.archives.after)
    : sameRules(before, after);
}
