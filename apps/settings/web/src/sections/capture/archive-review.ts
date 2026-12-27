import { html, nothing } from "lit";
import type { Edit } from "./api";
import { type ArchiveEditor, permitted, ruleFor } from "./archive-draft";
import { type ArchiveRule, outcomes } from "./archives";
import { profileLabel } from "./assignment";
import type { CaptureLabels } from "./display";
import { type Preview, targetKey } from "./preview";

function summary(labels: CaptureLabels, page: ArchiveEditor, rule: ArchiveRule, title: string) {
  const policy = permitted(page.options, rule.policy);
  return html`<div class="settings-page-capture-change" role="group" aria-label=${title} data-records=${rule.max_records}>
    <strong>${title}</strong>
    <p>${rule.outcomes.map((value) => outcomes[value]).join(", ")} · ${policy?.name ?? "Policy unavailable"}</p>
    <p>${rule.retention_days === null ? "No automatic expiry" : `${rule.retention_days} days`} · Up to
      ${rule.max_records} readings per session, including any pre-event readings.</p>
    <ol>${rule.channels.map((item) => html`<li>${labels.archiveReading(rule.target, item)}</li>`)}</ol>
  </div>`;
}

export function archiveSummary(labels: CaptureLabels, page: ArchiveEditor, edit: Edit, preview: Preview) {
  const key = targetKey(page.target);
  const next = ruleFor(edit, page.target);
  const assigned = preview.archives?.assigned_after.some((target) => targetKey(target) === key);
  return html`<h3 class="settings-page-card-title">${labels.archiveTarget(page.target)}</h3>
    ${page.previous ? summary(labels, page, page.previous, "Previous archive rule") : nothing}
    ${
      next
        ? html`
      ${summary(labels, page, next, "New archive rule")}
      <p class="quiet" data-assignment=${assigned ? "assigned" : "dormant"}>
        ${assigned ? "Profile assigned." : "Dormant until all selected devices use this profile."}
        Only selected archive inputs from eligible future sessions can be recorded.
      </p>`
        : html`<p data-state="off">Session archives will be off for this target.</p>`
    }
    ${Array.from(
      page.repairs,
      ([rule, policy]) => html`
      <div role="group" aria-label=${labels.archiveTarget(rule.target)} class="settings-page-capture-change"
        data-change=${policy ? "replace" : "off"}>
        <strong>${labels.archiveTarget(rule.target)} · ${profileLabel(edit, rule.profile)}</strong>
        <p>Policy unavailable → ${policy ? permitted(page.options, policy)?.name : "Turn off archives"}</p>
      </div>`,
    )}
    <p>Existing recordings and graph retention won’t change. Missing readings can’t be recovered.</p>`;
}
