import { html, nothing } from "lit";
import { phases, purposes } from "./api";
import { action, card, type Screen, type View } from "./controls";
import { deviceList, deviceView } from "./device";
import { type Draft, describe, differences, original } from "./draft";
import { byPurpose, cellEditor, create, editor, home } from "./editor";
import { overrideEditor } from "./override-editor";
import { overrideReview } from "./override-review";
import type { Preview } from "./preview";

function review(view: View, draft: Draft, preview: Preview) {
  const previous = original(draft);
  const workshop = draft.id === null;
  const rules = new Set(
    preview.impacts.flatMap(({ changes }) => changes.flatMap(({ rules }) => rules.map((r) => r.rule))),
  );
  return card(
    "Review changes",
    html`
    <p class="quiet">${previous && previous.name !== draft.name.trim() ? `${previous.name} → ` : nothing}${draft.name.trim()}</p>
    ${!workshop && !previous ? html`<p class="quiet">New profile · No devices assigned</p>` : nothing}
    ${differences(draft).map(
      ({ phase, purpose, before, after }) => html`
      <div class="settings-page-capture-change" data-phase=${phase} data-purpose=${purpose}>
        <strong>${phases[phase]} · ${purposes[purpose]}</strong><br>
        ${describe(before, workshop)} → ${describe(after, workshop)}
      </div>`,
    )}
    <p role="status" data-channels=${preview.impacts.length} data-preserved=${preview.preserved.length}>
      Registered channels affected: ${preview.impacts.length}. Overrides preserved: ${preview.preserved.length}.
    </p>
    ${
      rules.size
        ? html`<p class="banner" role="alert" data-rules=${rules.size}>
      Rules with affected inputs: ${rules.size}. Reducing detail may make rules unavailable without disabling them.
    </p>`
        : nothing
    }
    <div class="settings-page-capture-actions">
      ${action("Apply change", "apply", view.apply, true)}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  );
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
          ? "The settings or bindings may have changed. This edit wasn’t applied."
          : "The save may have reached the workshop. Check the latest settings before editing again."
      }
    </p>
    <p class="quiet">Reload, make a new edit and review its impact again.</p>
    <div>${action("Reload", "reload", view.reload, true)}</div>
  `,
  );
}

export function screen(view: View, page: Screen) {
  switch (page.kind) {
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
      if (page.editor.kind === "override") return overrideReview(view, page.editor.draft, page.preview);
      return review(view, page.editor.draft, page.preview);
    case "conflict":
    case "unconfirmed":
      return reloadRequired(view, page.kind);
    default: {
      const unexpected: never = page;
      return unexpected;
    }
  }
}
