import type { Capture } from "./api";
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

// A name shared by distinct identities needs a visible qualifier. Repeating
// the same identity (e.g. a printer with two heaters) is not a collision.
class Names {
  private readonly owners = new Map<string, string | null>();

  add(name: string, key: string) {
    const owner = this.owners.get(name);
    this.owners.set(name, owner === undefined || owner === key ? key : null);
  }

  qualify(name: string, identity: string) {
    return this.owners.get(name) === null ? `${name} · ${identity}` : name;
  }
}

function archiveSeries(channel: Reading): Series {
  return { capability: channel.capability, channel: channel.channel, device: channel };
}

export class CaptureLabels {
  private readonly devices = new Map<string, string>();
  private readonly rows = new Map<string, Display>();
  private readonly archiveTargets = new Map<string, string>();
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
      const name = this.archiveBinding(target, channel)?.name;
      if (name) this.archiveTargets.set(targetKey(target), name);
    }
  }

  private register(channel: Channel, row: Display) {
    const device = deviceKey(row.series.device);
    const key = seriesKey(row.series);
    if (row.device) {
      this.devices.set(device, row.device);
      this.deviceNames.add(row.device, device);
    }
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
    const name = this.devices.get(deviceKey(device));
    return name && this.deviceNames.qualify(name, deviceLabel(device));
  }

  device(device: Device) {
    return this.deviceName(device) ?? deviceLabel(device);
  }

  readingName(series: Series) {
    const name = this.rows.get(seriesKey(series))?.reading;
    return name && this.readingNames.get(deviceKey(series.device))?.qualify(name, readingLabel(series));
  }

  reading(series: Series) {
    return this.readingName(series) ?? readingLabel(series);
  }

  private bound(series: Series, binding: Binding) {
    return this.rows.get(seriesKey(series))?.bindings.find((item) => bindingMatches(item.binding, binding));
  }

  targetName(series: Series, binding: Binding) {
    const name = this.bound(series, binding)?.name;
    return name && this.targetNames.qualify(name, targetLabel(binding.resource));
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
    return row && this.ruleNames.qualify(row.name, `Rule ${input.rule}`);
  }

  archiveTarget(target: Target) {
    const name = this.archiveTargets.get(targetKey(target));
    return name ? this.targetNames.qualify(name, targetLabel(target)) : targetLabel(target);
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
