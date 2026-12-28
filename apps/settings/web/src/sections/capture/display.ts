import type { Capture, Edit, ProfileId } from "./api";
import type { Reading } from "./archives";
import {
  type Binding,
  type Channel,
  type Device,
  type Display,
  deviceKey,
  deviceLabel,
  type RuleInput,
  readingLabel,
  type Series,
  seriesKey,
  type Target,
  targetLabel,
} from "./channels";
import { bindingMatches, targetKey } from "./preview";

export function profileLabel(edit: Edit, id: ProfileId | null) {
  if (id === null) return "Unassigned";
  const name = edit.profiles.find((profile) => profile.id === id)?.name;
  if (!name) return id;
  const duplicate = edit.profiles.some((profile) => profile.name === name && profile.id !== id);
  return duplicate ? `${name} (${id})` : name;
}

// A name shared by distinct identities needs a qualifier. An identity
// with conflicting captions must fall back to its ID, in either order.
function remember(index: Map<string, string | null>, key: string, value: string) {
  const previous = index.get(key);
  index.set(key, previous === undefined || previous === value ? value : null);
}

class Names {
  private readonly owners = new Map<string, string | null>();
  private readonly captions = new Map<string, string | null>();

  add(name: string, key: string) {
    const caption = name.trim().replaceAll(/\s+/gu, " ");
    remember(this.owners, caption, key);
    remember(this.captions, key, caption);
  }

  qualify(key: string, identity: string) {
    const name = this.captions.get(key);
    if (!name) return undefined;
    return this.owners.get(name) === null ? `${name} · ${identity}` : name;
  }
}

function archiveSeries(channel: Reading): Series {
  return { capability: channel.capability, channel: channel.channel, device: channel };
}

export class CaptureLabels {
  private readonly rows = new Map<string, Display>();
  private readonly archiveTargets = new Set<string>();
  private readonly deviceNames = new Names();
  private readonly readingNames = new Map<string, Names>();
  private readonly targetNames = new Names();
  private readonly ruleNames = new Names();

  constructor(data: Capture, display: readonly Display[] | undefined) {
    if (!display) return;
    const names = new Map(display.map((row) => [seriesKey(row.series), row]));
    for (const channel of data.channels) {
      const row = names.get(seriesKey(channel.series));
      if (row) this.register(channel, row);
    }
    for (const { target, channel } of data.archive_options?.channels ?? []) {
      if (this.archiveBinding(target, channel)?.name) this.archiveTargets.add(targetKey(target));
    }
  }

  private register(channel: Channel, row: Display) {
    const device = deviceKey(row.series.device);
    const key = seriesKey(row.series);
    if (row.device) this.deviceNames.add(row.device, device);
    if (row.reading) {
      const names = this.readingNames.get(device) ?? new Names();
      names.add(row.reading, key);
      this.readingNames.set(device, names);
    }
    // Keep unnamed bindings too: an archive choice can have a named reading
    // even if the owner supplied no name for its machine or place.
    const bindings = channel.bindings.map((binding) => {
      const match = row.bindings.find((item) => bindingMatches(item.binding, binding));
      if (!match) return { binding, name: null, rules: [] };
      if (match.name) this.targetNames.add(match.name, targetKey(binding.resource));
      for (const rule of match.rules) this.ruleNames.add(rule.name, rule.rule);
      return match;
    });
    this.rows.set(key, { ...row, bindings });
  }

  deviceName(device: Device) {
    return this.deviceNames.qualify(deviceKey(device), deviceLabel(device));
  }

  device(device: Device) {
    return this.deviceName(device) ?? deviceLabel(device);
  }

  readingName(series: Series) {
    return this.readingNames.get(deviceKey(series.device))?.qualify(seriesKey(series), readingLabel(series));
  }

  reading(series: Series) {
    return this.readingName(series) ?? readingLabel(series);
  }

  private bound(series: Series, binding: Binding) {
    return this.rows.get(seriesKey(series))?.bindings.find((item) => bindingMatches(item.binding, binding));
  }

  targetName(series: Series, binding: Binding) {
    if (!this.bound(series, binding)?.name) return undefined;
    return this.targetNames.qualify(targetKey(binding.resource), targetLabel(binding.resource));
  }

  target(series: Series, binding: Binding) {
    return this.targetName(series, binding) ?? targetLabel(binding.resource);
  }

  binding(series: Series, binding: Binding) {
    const { revision, from, until } = binding;
    return `${this.target(series, binding)} · Binding ${revision} · From ${from}${until ? ` until ${until}` : ""}`;
  }

  rule(series: Series, input: RuleInput) {
    const row = this.bound(series, input.binding)?.rules.find(({ rule }) => rule === input.rule);
    return row && this.ruleNames.qualify(row.rule, `Rule ${input.rule}`);
  }

  archiveTarget(target: Target) {
    const key = targetKey(target);
    const name = this.archiveTargets.has(key) ? this.targetNames.qualify(key, targetLabel(target)) : undefined;
    return name ?? targetLabel(target);
  }

  // Archive references carry the revision, not the interval. Resolve them
  // only against the exact bindings already checked against the registration.
  private archiveBinding(target: Target, channel: Reading) {
    return this.rows
      .get(seriesKey(archiveSeries(channel)))
      ?.bindings.find(
        ({ binding }) => binding.revision === channel.revision && targetKey(binding.resource) === targetKey(target),
      );
  }

  archiveReading(target: Target, channel: Reading) {
    const series = archiveSeries(channel);
    const bound = this.archiveBinding(target, channel);
    const reading = bound ? this.reading(series) : readingLabel(series);
    const device = bound ? this.device(channel) : deviceLabel(channel);
    return `${reading} · ${device} · Binding ${channel.revision}`;
  }
}
