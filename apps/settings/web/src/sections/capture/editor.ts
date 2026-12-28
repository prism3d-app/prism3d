import { html, nothing } from "lit";
import { type Phase, type Profile, type Purpose, phases, purposes, type Schedule } from "./api";
import { archiveRow } from "./archive-editor";
import { assignmentActions } from "./assignment";
import { action, card, field, problem, row, type View } from "./controls";
import { profileLabel } from "./display";
import {
  type Choice,
  choice,
  type Draft,
  describe,
  differences,
  keep,
  type Mode,
  modes,
  newProfile,
  original,
  proposal,
  sample,
  validName,
} from "./draft";
import { retentionRows } from "./retention-editor";

const presets: Readonly<Record<string, readonly [string, string]>> = {
  monitoring_only: ["Monitoring only", "Off for every state and purpose"],
  diagnostics: ["Diagnostics", "Every graph reading · Other purposes inherit"],
  full_archival: ["Full archival", "Every archive input · Other purposes inherit"],
};

function start(view: View, trigger: string, profile?: Profile) {
  const base = view.data.edit;
  const draft: Draft = {
    base,
    trigger,
    id: profile?.id ?? null,
    name: profile?.name ?? "Workshop defaults",
    schedule: profile?.schedule ?? base.workshop,
  };
  view.show({ kind: "edit", draft }, profile ? "name" : "heading");
}

function presetRows(view: View, choose: (preset: Schedule) => void) {
  return view.data.presets.map((preset) => {
    const [name, detail] = (Object.hasOwn(presets, preset.name) && presets[preset.name]) || [
      preset.name,
      "Edit this starting schedule",
    ];
    return row(view, `preset-${preset.name}`, name, detail, () => choose(preset));
  });
}

export function home(view: View) {
  const { edit, presets, phases, purposes } = view.data;
  if (!phases.length || !purposes.length) {
    return card(
      "Capture unavailable",
      html`<p role="status" data-state="unavailable">There are no sampling options here.</p>
      <div>${action("Try again", "retry", view.reload, true)}</div>`,
    );
  }
  const first = [edit.workshop, edit.profiles, edit.devices, edit.series].every((rows) => !rows.length);
  if (!first || !presets.length) return profiles(view, first);
  const choose = (preset: Schedule) => start(view, `preset-${preset.name}`, newProfile("", preset.schedule));
  return html`${profiles(view, first)}
    ${card("Start with a preset", html`${presetRows(view, choose)}`, false)}`;
}

function profiles(view: View, first: boolean) {
  const { edit, channels } = view.data;
  const defaults = () => start(view, "defaults");
  const create = () => view.show({ kind: "create", name: "" }, "name");
  return card(
    first ? "Capture is off" : "Capture profiles",
    html`
    <p class="quiet">Recording starts off. Live monitoring continues independently and print qualification has its own threshold.</p>
    ${!channels.length ? html`<p class="quiet" role="status" data-state="empty">No channels registered yet. You can still prepare a schedule.</p>` : nothing}
    ${first ? nothing : row(view, "defaults", "Workshop defaults", "Off unless set for a state and purpose", defaults)}
    ${edit.profiles.map((profile) => {
      const count = edit.assignments.filter((item) => item.profile === profile.id).length;
      return html`${row(
        view,
        profile.id,
        profileLabel(edit, profile.id),
        `${count} ${count === 1 ? "assignment" : "assignments"}`,
        () => start(view, profile.id, profile),
      )}${assignmentActions(view, profile, count)}`;
    })}
    <div class="settings-page-capture-actions">
      ${action("New profile", "create", create, true)}
      ${first ? action("Workshop defaults", "defaults", defaults) : nothing}
    </div>
  `,
  );
}

export function create(view: View, name: string) {
  const choose = (preset?: Schedule) => {
    if (!validName(name)) return view.fail("name");
    start(view, "create", newProfile(name, preset?.schedule ?? []));
  };
  return card(
    "New capture profile",
    html`
    ${field(view, "name", "Profile name", name, (next) => view.show({ kind: "create", name: next }))}
    ${problem(view)}
    <p class="quiet">Choose how to start. You can change each state and purpose before saving.</p>
    ${presetRows(view, choose)}
    ${row(view, "custom", "Custom", "Inherit unless you set a value", () => choose())}
    <div>${action("Cancel", "cancel", view.back)}</div>
  `,
  );
}

function summary(draft: Draft, phase: Phase, purposesHere: readonly Purpose[]) {
  const values = purposesHere.flatMap((purpose) => {
    const value = sample(draft.schedule, phase, purpose);
    return value ? [`${purposes[purpose]}: ${describe(value, false)}`] : [];
  });
  if (values.length < purposesHere.length) values.push(draft.id === null ? "Unset values are off" : "Others inherit");
  return values.join(" · ");
}

export function editor(view: View, draft: Draft) {
  const previous = original(draft);
  const workshop = draft.id === null;
  const changed = (!workshop && draft.name.trim() !== previous?.name) || differences(draft).length > 0;
  const rename = (name: string) => view.show({ kind: "edit", draft: { ...draft, name } });
  const review = () => {
    if (!validName(draft.name)) return view.fail("name");
    view.review({ kind: "edit", draft }, proposal(draft));
  };
  return html`${card(
    workshop ? "Workshop defaults" : previous ? profileLabel(draft.base, previous.id) : "New capture profile",
    html`
    ${workshop ? nothing : field(view, "name", "Profile name", draft.name, rename)}
    ${problem(view)}
    <p class="quiet">${
      workshop
        ? "Unset values are off. Profiles and local overrides take priority."
        : "Unset values inherit workshop defaults. Device and series overrides take priority."
    }</p>
    <h3 class="settings-page-card-title">Sampling by state</h3>
    ${view.data.phases.map((phase) =>
      row(view, phase, phases[phase], summary(draft, phase, view.data.purposes), () =>
        view.show({ kind: "phase", draft, phase }, "heading"),
      ),
    )}
    ${retentionRows(view, draft)}
    ${archiveRow(view, draft)}
    <div class="settings-page-capture-actions">
      ${action("Review changes", "review", review, true, !changed)}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  )}${card(
    "How it works",
    html`
    <p class="quiet">Graph history, pre-event, archive and ordered automation inputs are independent.
      Turning off history alone won’t stop automation input.</p>
    <p class="quiet">On change includes target, quality and availability. Intervals keep outage and recovery edges.
      Even full detail never increases polling or fills gaps.</p>`,
    false,
  )}`;
}

function detail(draft: Draft, phase: Phase, purpose: Purpose) {
  const value = sample(draft.schedule, phase, purpose);
  if (value || draft.id === null) return describe(value, draft.id === null);
  return `Inherit · ${describe(sample(draft.base.workshop, phase, purpose) ?? "off", true)}`;
}

export function byPurpose(view: View, draft: Draft, phase: Phase) {
  return card(
    phases[phase],
    html`
    <p class="quiet">${draft.name} · Select a purpose. Changes here don’t affect other states.</p>
    ${view.data.purposes.map((purpose) =>
      row(view, purpose, purposes[purpose], detail(draft, phase, purpose), () =>
        view.show({ kind: "cell", draft, choice: choice(draft, phase, purpose) }, "heading"),
      ),
    )}
    <div>${action("Back", "back", view.back, true)}</div>
  `,
  );
}

function option(view: View, draft: Draft, current: Choice, mode: Mode) {
  const select = () => view.show({ kind: "cell", draft, choice: { ...current, mode } });
  const label = mode === "inherit" && draft.id === null ? "Unset" : modes[mode];
  return html`<button type="button" class="chip" aria-pressed=${current.mode === mode} @click=${select}>${label}</button>`;
}

const options: readonly Mode[] = ["inherit", "off", "on_change", "interval", "full"];

export function cellEditor(view: View, draft: Draft, current: Choice) {
  const { phase, purpose } = current;
  const update = (seconds: string) => view.show({ kind: "cell", draft, choice: { ...current, seconds } });
  const accept = () => {
    const next = keep(draft, current);
    if (!next) return view.fail("interval");
    view.show({ kind: "phase", draft: next, phase }, purpose);
  };
  return card(
    `${phases[phase]} · ${purposes[purpose]}`,
    html`
    <p class="quiet">${draft.name} · Current: ${detail(draft, phase, purpose)}</p>
    <div class="settings-page-capture-actions" role="group" aria-label="Sampling mode">
      ${options.map((mode) => option(view, draft, current, mode))}
    </div>
    ${current.mode === "interval" ? field(view, "interval", "Interval (seconds)", current.seconds, update) : nothing}
    ${problem(view)}
    <p class="quiet">${draft.id === null ? "Unset workshop values are off." : "Inherit follows future workshop changes. Off stops this purpose even when the workshop enables it."}</p>
    <div class="settings-page-capture-actions">
      ${action("Keep change", "keep", accept, true)}
      ${action("Cancel", "cancel", view.back)}
    </div>
  `,
  );
}
