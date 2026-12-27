import { html, nothing } from "lit";
import { type Capture, phases, purposes } from "./api";
import { affectedInputs } from "./automation";
import { type Channel, deviceLabel, type Effective, readingLabel, seriesKey } from "./channels";
import { action, card, type View } from "./controls";
import { bindings } from "./device";
import { modes } from "./draft";
import { effectiveLabel, type OverrideDraft, readings } from "./overrides";
import type { Change, Impact, Preview } from "./preview";

function matchesImpact(impact: Impact, { choice }: OverrideDraft) {
  const [change] = impact.changes;
  return change && impact.changes.length === 1 && change.phase === choice.phase && change.purpose === choice.purpose;
}

function maskedReadings({ scope, choice }: OverrideDraft, preview: Preview) {
  if (scope === "series") return [];
  return preview.preserved.filter(
    (cell) => cell.phase === choice.phase && cell.purpose === choice.purpose && cell.origin === "series",
  );
}

// A more specific override can mask every change. Require the owner's evidence
// for each registered reading, rather than treating a missing impact as safe.
export function matchesOverride(data: Capture, draft: OverrideDraft, preview: Preview) {
  if (preview.archives) return false;
  const { channel, scope } = draft;
  const channels = scope === "series" ? [channel] : readings(data, channel.series.device).active;
  const affected = new Map(preview.impacts.map((impact) => [seriesKey(impact.series), impact]));
  const masked = new Set(maskedReadings(draft, preview).map((cell) => seriesKey(cell.series)));
  for (const current of channels) {
    const key = seriesKey(current.series);
    if (masked.has(key)) continue;
    const impact = affected.get(key);
    if (!impact || !matchesImpact(impact, draft)) return false;
    affected.delete(key);
  }
  return affected.size === 0;
}

function result(view: View, channel: Channel, next: Effective, change?: Change) {
  const { edit } = view.data;
  return html`
    <div role="group" aria-label=${readingLabel(channel.series)} class="settings-page-input"
      data-preserved=${!change}
      data-origin=${typeof next.origin === "object" ? "profile" : next.origin}
      data-profile=${typeof next.origin === "object" ? next.origin.profile : nothing}
      data-sampling=${typeof next.sampling === "object" ? next.sampling.interval_seconds : next.sampling}>
      <strong>${readingLabel(channel.series)}</strong>
      <p>${change ? `${effectiveLabel(edit, change.before)} → ` : "Unchanged · "}${effectiveLabel(edit, next)}</p>
      ${change ? nothing : html`<p>This reading still overrides the device.</p>`}
      ${bindings(channel)}
    </div>
    ${change && affectedInputs(view, channel, change.rules, change.phase)}`;
}

function outcomes(view: View, draft: OverrideDraft, preview: Preview) {
  const active = readings(view.data, draft.channel.series.device).active;
  const channels = new Map(active.map((reading) => [seriesKey(reading.series), reading]));
  const changes = preview.impacts.map(({ series, changes }) => {
    const current = channels.get(seriesKey(series));
    const [change] = changes;
    return current && change && result(view, current, change.after, change);
  });
  const masked = maskedReadings(draft, preview).map((cell) => {
    const current = channels.get(seriesKey(cell.series));
    return current && result(view, current, cell);
  });
  return html`${changes}${masked}`;
}

export function overrideReview(view: View, draft: OverrideDraft, preview: Preview) {
  const {
    channel,
    scope,
    choice: { phase, purpose, mode, seconds },
  } = draft;
  const actionName = mode === "inherit" ? "Reset to inherit" : mode === "off" ? "Turn off" : "Apply change";
  return html`${card(
    "Review changes",
    html`
    <p>${deviceLabel(channel.series.device)}</p>
    <p class="quiet">${phases[phase]} · ${purposes[purpose]} · ${scope === "series" ? "This reading" : "This device"}</p>
    <p>${mode === "interval" ? `Every ${seconds} s` : modes[mode]}</p>
    ${outcomes(view, draft, preview)}
    <div class="settings-page-capture-actions">
      ${action(actionName, "apply", view.apply, true)}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  )}${card(
    "Independent settings",
    html`
    <p>Other purposes and states stay unchanged. Graph history can’t replace ordered input.
      Turning off the graph alone won’t stop automation input.</p>
    <p>Rules aren’t enabled or disabled here. Capture never increases automatically.</p>
    <p>Existing recordings remain. Re-enabling capture won’t fill earlier gaps.</p>
    ${view.links.automations ? html`<div><a class="link-chip" href=${view.links.automations}>Automations</a></div>` : nothing}
  `,
    false,
  )}`;
}
