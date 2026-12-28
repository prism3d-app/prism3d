import { html, nothing } from "lit";
import { phases, purposes } from "./api";
import { ruleFor, targets } from "./archive-draft";
import { archiveEditor, archiveTargets } from "./archive-editor";
import { archivePicker } from "./archive-picker";
import { archiveSummary } from "./archive-review";
import { applied, assignment, deviceCount } from "./assignment";
import { deviceKey, deviceLabel } from "./channels";
import { action, card, type Screen, type View } from "./controls";
import { deviceList, deviceView, returnToDevice } from "./device";
import { type Draft, describe, differences, original } from "./draft";
import { byPurpose, cellEditor, create, editor, home } from "./editor";
import { impact } from "./impact";
import { overrideEditor } from "./override-editor";
import { overrideReview } from "./override-review";
import { targetKey } from "./preview";
import { retentionEditor, retentionSummary, retentionTrigger } from "./retention-editor";

function profileSummary(view: View, draft: Draft) {
  const previous = original(draft);
  const workshop = draft.id === null;
  const assigned = draft.base.assignments.filter(({ profile }) => draft.id === profile);
  const active = new Set(view.data.channels.map(({ series }) => deviceKey(series.device)));
  const inactive = assigned.filter(({ device }) => !active.has(deviceKey(device)));
  return html`
    <p class="quiet">${previous && previous.name !== draft.name.trim() ? `${previous.name} → ` : nothing}${draft.name.trim()}</p>
    ${!workshop && !previous ? html`<p class="quiet">New profile · No devices assigned</p>` : nothing}
    ${assigned.length ? html`<p class="quiet">Shared profile · ${deviceCount(assigned.length)} assigned</p>` : nothing}
    ${inactive.map(({ device }) => html`<p class="quiet" data-state="inactive">Readings unavailable: ${deviceLabel(device)}</p>`)}
    ${differences(draft).map(
      ({ phase, purpose, before, after }) => html`
      <div class="settings-page-capture-change" data-phase=${phase} data-purpose=${purpose}>
        <strong>${phases[phase]} · ${purposes[purpose]}</strong><br>
        ${describe(before, workshop)} → ${describe(after, workshop)}
      </div>`,
    )}`;
}

function review(view: View, { editor, edit, preview }: Extract<Screen, { kind: "review" }>) {
  if (editor.kind === "override") return overrideReview(view, editor.draft, preview);
  const bulk = editor.kind === "assign";
  return html`${card(
    bulk ? `Review ${deviceCount(editor.draft.selected.size)}` : "Review changes",
    html`
    ${bulk ? nothing : profileSummary(view, editor.draft)}
    ${editor.kind === "retention" ? retentionSummary(editor, edit) : nothing}
    ${editor.kind === "archive" ? archiveSummary(view.labels, editor, edit, preview) : nothing}
    ${impact(view, editor, edit, preview)}
    <div class="settings-page-capture-actions">
      ${action(bulk ? "Apply together" : "Apply change", "apply", view.apply, true)}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  )}${card(
    "What stays the same",
    html`
    <p class="quiet">Device and reading overrides remain. No change to polling, print qualification or equipment.
    Access, devices and bindings are checked again on save.</p>`,
    false,
  )}`;
}

export function denied(ingress: boolean, leave: () => void) {
  return card(
    "Access changed",
    html`
    <p tabindex="-1" role="alert" data-code="denied">Drafts and capture details were cleared.
      ${ingress ? "Reopen from Home Assistant to verify access." : "Reload Settings to verify Admin access."}</p>
    <div>${action("Back to Settings", "leave", leave, true)}</div>
  `,
    false,
  );
}

export function readFailure(retry: () => void, saved: boolean) {
  return card(
    "Capture unavailable",
    html`
    <p role="alert" tabindex="-1" data-code="unavailable">${saved ? "Changes saved. " : ""}
      Couldn’t load capture settings. Check the connection and try again.</p>
    <div>${action("Try again", "retry", retry, true)}</div>
  `,
  );
}

function reloadRequired(view: View, code: "conflict" | "unconfirmed") {
  return card(
    code === "conflict" ? "Capture changed" : "Save not confirmed",
    html`
    <p class="banner" role="alert" tabindex="-1" data-code=${code}>
      ${
        code === "conflict"
          ? "The devices, bindings or settings may have changed. This edit wasn’t applied."
          : "The save may have reached the workshop. Check the latest settings before editing again."
      }
    </p>
    <p class="quiet">Reload, make a new edit and review its impact again.</p>
    <div>${action("Reload", "reload", view.reload, true)}</div>
  `,
  );
}

// Escape and Cancel return to the same draft and trigger, never to an
// in-flight review or a page whose authority has been invalidated.
export function back(page: Screen, show: View["show"]) {
  switch (page.kind) {
    case "retention":
      return show({ kind: "edit", draft: page.draft }, retentionTrigger(page));
    case "archive-pick":
      return show(page.editor, page.field);
    case "archive":
      if (targets(page).length > 1)
        return show({ kind: "archive-targets", draft: page.draft, options: page.options }, targetKey(page.target));
      return show({ kind: "edit", draft: page.draft }, "archives");
    case "archive-targets":
      return show({ kind: "edit", draft: page.draft }, "archives");
    case "device":
      return show({ kind: "home" }, deviceKey(page.draft.device));
    case "override": {
      const { draft, focus } = returnToDevice(page.draft);
      return show({ kind: "device", draft }, focus);
    }
    case "create":
      return show({ kind: "home" }, "create");
    case "assign":
    case "edit":
      return show({ kind: "home" }, page.draft.trigger);
    case "review":
      if (page.editor.kind === "archive" && !ruleFor(page.edit, page.editor.target)) {
        return show(page.editor, "off");
      }
      return show(page.editor, "review");
    case "phase":
      return show({ kind: "edit", draft: page.draft }, page.phase);
    case "cell":
      return show({ kind: "phase", draft: page.draft, phase: page.choice.phase }, page.choice.purpose);
    case "applied":
      return show({ kind: "home" }, page.receipt.trigger);
    case "home":
    case "saved":
    case "conflict":
    case "policy":
    case "unconfirmed":
    case "previewing":
    case "saving":
      return;
    default: {
      const unexpected: never = page;
      return unexpected;
    }
  }
}

export function screen(view: View, page: Screen) {
  switch (page.kind) {
    case "retention":
      return retentionEditor(view, page);
    case "archive-targets":
      return archiveTargets(view, page);
    case "archive":
      return archiveEditor(view, page);
    case "archive-pick":
      return archivePicker(view, page);
    case "policy":
      return card(
        "Policy unavailable",
        html`
        <p class="banner" tabindex="-1" role="alert" data-code="policy">The selected Storage policy is no longer available.
          Nothing was saved or substituted. Reload and choose an approved policy before reviewing again.</p>
        <div>${action("Reload", "reload", view.reload, true)}</div>`,
      );
    case "device":
      return deviceView(view, page.draft);
    case "override":
      return overrideEditor(view, page.draft);
    case "home":
    case "saved":
      return html`${home(view)}${deviceList(view)}`;
    case "create":
      return create(view, page.name);
    case "edit":
      return editor(view, page.draft);
    case "phase":
      return byPurpose(view, page.draft, page.phase);
    case "cell":
      return cellEditor(view, page.draft, page.choice);
    case "previewing":
      return html`<p role="status" data-state="previewing">Checking changes…</p>`;
    case "saving":
      return html`<p role="status" data-state="saving">Saving changes…</p>`;
    case "review":
      return review(view, page);
    case "assign":
      return assignment(view, page.draft);
    case "applied":
      return applied(view, page.receipt);
    case "conflict":
    case "unconfirmed":
      return reloadRequired(view, page.kind);
    default: {
      const unexpected: never = page;
      return unexpected;
    }
  }
}
