import { html, nothing } from "lit";
import {
  type ArchiveContext,
  type ArchiveEditor,
  type ArchivePicker,
  archiveEdit,
  eligibleReadings,
  errors,
  otherWithdrawals,
  permitted,
  startArchive,
  targets,
  unchangedArchive,
} from "./archive-draft";
import { outcomes, type Policy, readingKey } from "./archives";
import { profileLabel } from "./assignment";
import { action, card, numericField, problem, row, type View } from "./controls";
import { type Draft, validName } from "./draft";
import { targetKey } from "./preview";

export function archiveRow(view: View, draft: Draft) {
  const options = view.data.archive_options;
  const id = draft.id;
  if (!id || !options || !view.data.purposes.includes("archive")) return nothing;
  const context = { draft: { ...draft, id }, options };
  const choices = targets(context);
  const count = draft.base.archives?.filter((rule) => rule.profile === id).length ?? 0;
  const open = () => {
    if (!validName(draft.name)) return view.fail("name");
    const [only] = choices;
    if (only && choices.length === 1) view.show(startArchive(context, only), "heading");
    else view.show({ kind: "archive-targets", ...context }, "heading");
  };
  return row(
    view,
    "archives",
    "Session archives",
    count ? `${count} configured · Eligible sessions only` : "Off · Choose eligible sessions",
    open,
  );
}

export function archiveTargets(view: View, context: ArchiveContext) {
  const choices = targets(context);
  return card(
    "Session archives",
    html`
    <p class="quiet">${context.draft.name} · Choose a printer or drying place. Each can use one profile for archives.</p>
    ${choices.length ? nothing : html`<p role="status" data-state="no-targets">No available readings for this profile.</p>`}
    ${choices.map((owner) => {
      const editor = startArchive(context, owner);
      const detail = editor.previous ? "Configured" : "Off";
      return row(view, targetKey(owner), view.labels.archiveTarget(owner), detail, () => view.show(editor, "heading"));
    })}
    <div>${action("Cancel", "cancel", view.back)}</div>
  `,
  );
}

function numberField(view: View, page: ArchiveEditor, key: "days" | "count", label: string) {
  const { limits, error } = page;
  return numericField(view, key, label, limits[key], error === key, (value) =>
    view.show({ ...page, error: null, limits: { ...limits, [key]: value } }),
  );
}

function selectors(view: View, page: ArchiveEditor) {
  const { limits, options } = page;
  const choice = permitted(options, limits.policy);
  const pick = (field: ArchivePicker["field"]) => () =>
    view.show(
      {
        kind: "archive-pick",
        field,
        editor: { ...page, error: null },
        channels: limits.channels,
        outcomes: limits.outcomes,
      },
      "heading",
    );
  return html`
    ${row(
      view,
      "outcomes",
      "machine" in page.target ? "Print outcomes" : "Drying outcomes",
      limits.outcomes.map((value) => outcomes[value]).join(", ") || "Choose outcomes",
      pick("outcomes"),
    )}
    ${row(view, "channels", "Selected readings", `${limits.channels.length} selected`, pick("channels"))}
    ${row(view, "policy", "Storage policy", choice?.name ?? "Choose a policy", pick("policy"))}
    ${
      !choice && !page.error && (limits.policy || !options.policies.length)
        ? html`<p class="banner" role="alert" data-code="policy">Policy unavailable. No other policy was substituted.
        ${options.policies.length ? "Choose again." : "An approved Storage policy is required."}</p>`
        : nothing
    }
  `;
}

function unavailablePolicies(view: View, page: ArchiveEditor) {
  const missing = otherWithdrawals(page);
  if (!missing.length) return nothing;
  return html`<h3 class="settings-page-card-title">Other unavailable policies</h3>
    <p class="quiet">Storage checks all archive rules together. Choose a policy or turn off each affected target.
      Replace missing readings from their own profile before recording again.</p>
    ${missing.map((rule) => {
      const select = (policy: Policy | null) =>
        view.show({ ...page, error: null, repairs: new Map(page.repairs).set(rule, policy) });
      const current = page.repairs.get(rule);
      const available = eligibleReadings({ target: rule.target, options: page.options });
      const bound = rule.channels.every((item) => available.has(readingKey(item)));
      const target = view.labels.archiveTarget(rule.target);
      return html`<div role="group" aria-label=${target} class="settings-page-capture-change">
        <strong>${target}</strong>
        <p>${profileLabel(page.draft.base, rule.profile)}</p>
        <div class="settings-page-capture-actions">
          ${
            bound
              ? page.options.policies.map(
                  ({ name, policy }) => html`
            <button type="button" class="chip" aria-pressed=${policy === current} @click=${() => select(policy)}>${name}</button>`,
                )
              : nothing
          }
          <button type="button" class="chip" aria-pressed=${current === null} @click=${() => select(null)}>Turn off</button>
        </div>
      </div>`;
    })}`;
}

export function archiveEditor(view: View, page: ArchiveEditor) {
  const { draft, limits, options, error } = page;
  const review = (remove: boolean) => {
    const edit = archiveEdit(page, remove);
    if (typeof edit === "string") return view.show({ ...page, error: edit }, "alert");
    view.review({ ...page, error: null }, edit);
  };
  const expiry = () => view.show({ ...page, error: null, limits: { ...limits, indefinite: !limits.indefinite } });
  return html`${card(
    "Session archives",
    html`
    <p class="quiet">${draft.name} · ${view.labels.archiveTarget(page.target)}. Only eligible recorded sessions can be archived.
      Print qualification is separate.</p>
    ${problem(view)}
    ${error ? html`<p class="banner" role="alert" tabindex="-1" id=${`${view.prefix}-limit`} data-code=${error}>${errors[error]}</p>` : nothing}
    ${selectors(view, page)}
    <label class="checkbox"><input type="checkbox" .checked=${limits.indefinite} @change=${expiry}>
      <span>No automatic expiry</span></label>
    ${limits.indefinite ? nothing : numberField(view, page, "days", "Keep archives (days)")}
    ${numberField(view, page, "count", "Maximum readings per session")}
    <p class="quiet">Up to ${options.max_retention_days} days after the session ends and ${options.max_records} readings per session, including any pre-event readings.</p>
    ${unavailablePolicies(view, page)}
    <div class="settings-page-capture-actions">
      ${action("Review limits", "review", () => review(false), true, unchangedArchive(page))}
      ${page.previous ? action("Turn off archives", "off", () => review(true)) : nothing}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  )}${card(
    "Separate from graphs",
    html`
    <p>Only verified, published recordings can be opened. A limit can leave gaps in a verified recording.
      A failed or unfinished publication can’t be read.</p>
    <p>Only readings selected for archive input are kept. All selected devices must be assigned this profile.
      Turning off archives stops new recordings, not graph history or automation inputs.</p>
  `,
    false,
  )}`;
}
