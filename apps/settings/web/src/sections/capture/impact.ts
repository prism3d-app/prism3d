import { html, nothing } from "lit";
import { type Edit, phases, purposes } from "./api";
import { assignmentSummary } from "./assignment";
import { affectedInputs } from "./automation";
import { type Channel, deviceKey, type Effective, type Series, seriesKey, type Target } from "./channels";
import type { ProfileEditor, View } from "./controls";
import { bindings } from "./device";
import type { CaptureLabels } from "./display";
import { effectiveLabel } from "./overrides";
import { type Change, type Impact, type Preview, targetKey } from "./preview";
import { retentionImpact } from "./retention-impact";

function identity(labels: CaptureLabels, series: Series) {
  return html`<strong>${labels.reading(series)}</strong>
    <p class="settings-page-capture-identity">${labels.device(series.device)}</p>`;
}

function value(edit: Edit, { sampling, origin }: Effective) {
  return html`<dd class="settings-page-capture-value"
    data-origin=${typeof origin === "string" ? origin : origin.profile}
    data-sampling=${typeof sampling === "string" ? sampling : sampling.interval_seconds}>
    ${effectiveLabel(edit, { sampling, origin })}
  </dd>`;
}

function difference(view: View, edit: Edit, channel: Channel, change: Change) {
  return html`<strong>${phases[change.phase]} · ${purposes[change.purpose]}</strong>
    <dl class="settings-page-capture-values">
      <dt>Before</dt>${value(view.data.edit, change.before)}
      <dt>After</dt>${value(edit, change.after)}
    </dl>
    ${affectedInputs(view, channel, change.rules, change.phase)}`;
}

function reading(view: View, edit: Edit, row: Impact, channel: Channel) {
  return html`<div class="settings-page-capture-change">
    ${identity(view.labels, row.series)}
    ${bindings(view, channel)}
    ${row.changes.map((change) => difference(view, edit, channel, change))}
    ${"retention" in row ? retentionImpact(row.retention, view.data.edit, edit) : nothing}
  </div>`;
}

function archiveAssignments(labels: CaptureLabels, archives: NonNullable<Preview["archives"]>) {
  const targets = (values: readonly Target[]) => new Set(values.map(targetKey));
  const before = targets(archives.assigned_before);
  const after = targets(archives.assigned_after);
  const changes = [...archives.assigned_before, ...archives.assigned_after].filter(
    (target) => before.has(targetKey(target)) !== after.has(targetKey(target)),
  );
  if (!changes.length) return nothing;
  return html`<div role="group" aria-label="Archive assignments">
    <h3 class="settings-page-card-title">Archive assignments</h3>
    <ul>${changes.map(
      (target) => html`<li data-assigned=${after.has(targetKey(target))}>
      ${labels.archiveTarget(target)} · ${after.has(targetKey(target)) ? "Dormant → Assigned" : "Assigned → Dormant"}
    </li>`,
    )}</ul>
    <p>Assignment alone doesn’t guarantee recording, storage availability or access to an archive.</p>
  </div>`;
}

function scope(editor: ProfileEditor) {
  if (editor.kind === "assign") return editor.draft.selected;
  const { base, id } = editor.draft;
  if (!id) return null;
  return new Set(base.assignments.filter((row) => row.profile === id).map((row) => deviceKey(row.device)));
}

export function matchesScope(editor: ProfileEditor, preview: Preview) {
  const devices = scope(editor);
  return !devices || preview.impacts.every(({ series }) => devices.has(deviceKey(series.device)));
}

function kept(labels: CaptureLabels, edit: Edit, preserved: Preview["preserved"]) {
  return html`<div role="group" aria-label="Preserved overrides" class="settings-page-capture-group">
    <h3 class="settings-page-card-title">Preserved overrides</h3>
    ${preserved.map(
      (row) => html`<div class="settings-page-capture-change" role="group"
        aria-label=${labels.deviceName(row.series.device) ?? row.series.device.device}
        data-generation=${row.series.device.generation}>
      ${identity(labels, row.series)}
      <dl class="settings-page-capture-values">
        <dt>${phases[row.phase]} · ${purposes[row.purpose]}</dt>${value(edit, row)}
      </dl>
    </div>`,
    )}
  </div>`;
}

export function impact(view: View, editor: ProfileEditor, edit: Edit, preview: Preview) {
  const devices = scope(editor);
  const channels = new Map(view.data.channels.map((row) => [seriesKey(row.series), row]));
  // The owner reports unchanged overrides for the whole workshop, not just this edit.
  const preserved = preview.preserved.filter(({ series }) => !devices || devices.has(deviceKey(series.device)));
  const affected = new Set(preview.impacts.map(({ series }) => deviceKey(series.device)));
  const rules = new Set(
    preview.impacts.flatMap(({ changes }) => changes.flatMap(({ rules }) => rules.map((r) => r.rule))),
  );
  return html`
    <p role="status" data-devices=${affected.size} data-channels=${preview.impacts.length} data-preserved=${preserved.length}>
      Devices with changed readings: ${affected.size}. Readings affected: ${preview.impacts.length}, including inactive states.
      Overrides preserved: ${preserved.length}. Automations affected: ${rules.size}.
    </p>
    ${
      rules.size
        ? html`<p class="banner" role="alert" data-rules=${rules.size}>
      Inputs may become unavailable. Rules keep their enabled setting. Sufficient detail doesn’t guarantee uninterrupted evidence.
    </p>`
        : nothing
    }
    ${preview.archives ? archiveAssignments(view.labels, preview.archives) : nothing}
    ${editor.kind === "assign" ? assignmentSummary(view.labels, editor.draft) : nothing}
    ${
      preview.impacts.length
        ? html`<div role="group" aria-label="Changed readings" class="settings-page-capture-group">
      ${preview.impacts.map((row) => {
        const channel = channels.get(seriesKey(row.series));
        return channel && reading(view, edit, row, channel);
      })}
    </div>`
        : nothing
    }
    ${preserved.length ? kept(view.labels, edit, preserved) : nothing}`;
}
