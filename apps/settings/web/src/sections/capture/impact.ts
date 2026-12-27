import { html, nothing } from "lit";
import { type Edit, phases, purposes } from "./api";
import { assignmentSummary } from "./assignment";
import {
  bindingLabel,
  deviceKey,
  type Effective,
  type Eligibility,
  readingLabel,
  type Series,
  type Target,
  targetLabel,
} from "./channels";
import type { Editor } from "./controls";
import { describe } from "./draft";
import { type Change, type Impact, type Preview, type RuleImpact, targetKey } from "./preview";
import { retentionImpact, source } from "./retention-impact";

function identity(series: Series) {
  const { device } = series;
  return html`<strong>${readingLabel(series)}</strong>
    <p class="settings-page-capture-identity">Device <span>${device.device}</span> · Source ${device.source} · Generation ${device.generation}</p>`;
}

function value(edit: Edit, { sampling, origin }: Effective) {
  return html`<dd class="settings-page-capture-value"
    data-origin=${typeof origin === "string" ? origin : origin.profile}
    data-sampling=${typeof sampling === "string" ? sampling : sampling.interval_seconds}>
    ${describe(sampling, false)} · ${source(edit, origin)}
  </dd>`;
}

const eligibility: Record<Eligibility, string> = {
  disabled: "Input off",
  too_coarse: "Insufficient detail",
  sufficient: "Sufficient detail",
};

function ruleImpact({ binding, rule, before, after }: RuleImpact) {
  return html`<div role="group" aria-label=${rule} data-before=${before} data-after=${after}>
    <strong>Automation ${rule}</strong>
    <p>${eligibility[before]} → ${eligibility[after]}</p>
    <p class="settings-page-capture-identity">${bindingLabel(binding)}</p>
  </div>`;
}

function difference(base: Edit, edit: Edit, change: Change) {
  return html`<strong>${phases[change.phase]} · ${purposes[change.purpose]}</strong>
    <dl class="settings-page-capture-values">
      <dt>Before</dt>${value(base, change.before)}
      <dt>After</dt>${value(edit, change.after)}
    </dl>
    ${change.rules.map(ruleImpact)}`;
}

function reading(base: Edit, edit: Edit, row: Impact) {
  return html`<div class="settings-page-capture-change">
    ${identity(row.series)}
    ${row.bindings.map((binding) => html`<p class="settings-page-capture-identity">${bindingLabel(binding)}</p>`)}
    ${row.changes.map((change) => difference(base, edit, change))}
    ${"retention" in row ? retentionImpact(row.retention, base, edit) : nothing}
  </div>`;
}

function archiveAssignments(archives: NonNullable<Preview["archives"]>) {
  const targets = (values: readonly Target[]) => new Set(values.map(targetKey));
  const before = targets(archives.assigned_before);
  const after = targets(archives.assigned_after);
  const changes = [...archives.assigned_before, ...archives.assigned_after].filter(
    (target) => before.has(targetKey(target)) !== after.has(targetKey(target)),
  );
  return html`<div role="group" aria-label="Archive assignments">
    <h3 class="settings-page-card-title">Archive assignments</h3>
    <ul>${changes.map(
      (target) => html`<li data-assigned=${after.has(targetKey(target))}>
      ${targetLabel(target)} · ${after.has(targetKey(target)) ? "Dormant → Assigned" : "Assigned → Dormant"}
    </li>`,
    )}</ul>
    <p>Assignment alone doesn’t guarantee recording, storage availability or access to an archive.</p>
  </div>`;
}

function scope(editor: Editor) {
  if (editor.kind === "assign") return editor.draft.selected;
  const { base, id } = editor.draft;
  if (!id) return null;
  return new Set(base.assignments.filter((row) => row.profile === id).map((row) => deviceKey(row.device)));
}

export function matchesScope(editor: Editor, preview: Preview) {
  const devices = scope(editor);
  return !devices || preview.impacts.every(({ series }) => devices.has(deviceKey(series.device)));
}

function kept(edit: Edit, preserved: Preview["preserved"]) {
  return html`<div role="group" aria-label="Preserved overrides" class="settings-page-capture-group">
    <h3 class="settings-page-card-title">Preserved overrides</h3>
    ${preserved.map(
      (row) => html`<div class="settings-page-capture-change" role="group" aria-label=${row.series.device.device}
        data-generation=${row.series.device.generation}>
      ${identity(row.series)}
      <dl class="settings-page-capture-values">
        <dt>${phases[row.phase]} · ${purposes[row.purpose]}</dt>${value(edit, row)}
      </dl>
    </div>`,
    )}
  </div>`;
}

export function impact(editor: Editor, edit: Edit, preview: Preview) {
  const devices = scope(editor);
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
    ${preview.archives ? archiveAssignments(preview.archives) : nothing}
    ${editor.kind === "assign" ? assignmentSummary(editor.draft) : nothing}
    ${
      preview.impacts.length
        ? html`<div role="group" aria-label="Changed readings" class="settings-page-capture-group">
      ${preview.impacts.map((row) => reading(editor.draft.base, edit, row))}
    </div>`
        : nothing
    }
    ${preserved.length ? kept(edit, preserved) : nothing}`;
}
