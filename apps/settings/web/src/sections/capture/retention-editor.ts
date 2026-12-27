import { html, nothing } from "lit";
import { type Edit, phases } from "./api";
import { action, card, numericField, problem, row, type View } from "./controls";
import { type Draft, describe, proposal, sample, validName } from "./draft";
import type { RetentionError } from "./retention";
import { changes, changeUnits, type Form, type GraphForm, type Panel, setting, start } from "./retention-form";

export interface RetentionEditor {
  readonly kind: "retention";
  readonly draft: Draft;
  readonly form: Form;
  readonly custom: boolean;
  readonly error: RetentionError | null;
}

const names = { graph: "Graph history", pre_event: "Before an event" };

export function retentionTrigger(page: RetentionEditor) {
  return `retention-${page.form.kind}`;
}

export function retentionRows(view: View, draft: Draft) {
  const entry = (panel: Panel) => {
    const page: RetentionEditor = { kind: "retention", draft, ...start(panel, draft), error: null };
    return row(view, retentionTrigger(page), names[panel], setting(panel, draft.base, draft.id), () => {
      if (!validName(draft.name)) return view.fail("name");
      view.show(page, "heading");
    });
  };
  return html`
    ${view.data.purposes.includes("history") ? entry("graph") : nothing}
    ${view.data.purposes.includes("pre_event") ? entry("pre_event") : nothing}`;
}

function consequence(panel: Panel) {
  return panel === "graph"
    ? html`<p class="quiet">Summaries show counts and extremes for complete intervals. Captured resolution
        skips grouping, but display limits still apply. Expiry removes older graph history at the next cleanup,
        not archives or ordered rule inputs. Extending or turning off expiry can’t restore expired or missed readings.</p>`
    : html`<p class="quiet">The first limit reached drops the oldest readings. Lower limits trim the buffer on save.
        Raising them can’t recover gaps. Only an authorized session can include the buffer,
        and an open session keeps its original selection.</p>`;
}

export function retentionSummary({ form, draft }: RetentionEditor, edit: Edit) {
  return html`<div class="settings-page-capture-change" role="group" aria-label=${names[form.kind]}>
    <strong>${names[form.kind]}</strong>
    <p>${setting(form.kind, draft.base, draft.id)} → ${setting(form.kind, edit, draft.id)}</p>
    ${consequence(form.kind)}
  </div>`;
}

function validation(view: View, error: RetentionError) {
  const limits = view.data.retention_options;
  const max = limits.max_graph_seconds;
  const messages = {
    age: `Enter a whole age from zero through ${max} seconds.`,
    "tier-age": `Each age must be later than the previous one and at most ${max} seconds.`,
    interval: `Enter a positive whole interval up to ${max} seconds.`,
    "tier-interval": `Each interval must be longer than the previous one and at most ${max} seconds.`,
    expiry: `Keep history longer than the last tier age. Enter a positive duration up to ${max} seconds.`,
    window: `Enter a positive whole duration up to ${limits.max_pre_event_seconds} seconds.`,
    records: `Enter a whole number of readings from 1 through ${limits.max_records}.`,
  };
  return html`<p class="banner" role="alert" id=${`${view.prefix}-limit`} data-code=${error.code}>
    ${messages[error.code]}
  </p>`;
}

function chip(label: string, pressed: boolean, choose: () => void, disabled = false) {
  return html`<button type="button" class="chip" aria-pressed=${pressed} ?disabled=${disabled}
    @click=${choose}>${label}</button>`;
}

function units(form: Form, update: (next: Form) => void) {
  const next = changeUnits(form);
  const select = (seconds: boolean) => {
    if (form.seconds !== seconds && next) update(next);
  };
  return html`<div class="settings-page-capture-actions" role="group" aria-label="Time units">
    ${chip(form.kind === "graph" ? "Hours, minutes and days" : "Minutes", !form.seconds, () => select(false), form.seconds && !next)}
    ${chip("Seconds", form.seconds, () => select(true), !form.seconds && !next)}
  </div>`;
}

function fields(view: View, page: RetentionEditor) {
  const update = (form: Form, focus?: string) => view.show({ ...page, form, error: null }, focus);
  const field = (key: string, label: string, value: string, change: (value: string) => void) => {
    const invalid = page.error?.field === key;
    return html`${numericField(view, key, label, value, invalid, change)}
      ${invalid ? validation(view, page.error) : nothing}`;
  };
  const { form } = page;
  const limits = view.data.retention_options;
  return html`${units(form, update)}
    ${
      form.kind === "graph"
        ? graphFields(form, limits.max_tiers, field, update)
        : html`
        ${field("window", `Time before event (${form.seconds ? "seconds" : "minutes"})`, form.window, (window) =>
          update({ ...form, window }),
        )}
        ${field("records", "Maximum readings per series", form.records, (records) => update({ ...form, records }))}
        <p class="quiet">Whole numbers only. Up to ${limits.max_pre_event_seconds} seconds and ${limits.max_records} readings per series.</p>`
    }`;
}

function graphFields(
  form: GraphForm,
  maxTiers: number,
  field: (
    key: string,
    label: string,
    value: string,
    change: (value: string) => void,
  ) => ReturnType<typeof numericField>,
  update: (next: GraphForm, focus?: string) => void,
) {
  const { tiers, expiry, seconds } = form;
  const add = () => update({ ...form, tiers: [...tiers, { age: "", interval: "" }] }, `age-${tiers.length}`);
  const captured = () => (tiers.length ? update({ ...form, tiers: [] }) : add());
  const toggleExpiry = () => update({ ...form, expiry: expiry === null ? "" : null });
  return html`
    <p class="quiet">Age starts at the observation. Use whole numbers and up to ${maxTiers} tiers.
      Ages and intervals must both increase from one tier to the next. Use seconds for finer limits.</p>
    <div class="settings-page-capture-actions">
      ${chip("Captured resolution", tiers.length === 0, captured)}
    </div>
    ${tiers.map((tier, index) => {
      const set = (next: typeof tier) => update({ ...form, tiers: tiers.map((t, i) => (i === index ? next : t)) });
      const remove = () => update({ ...form, tiers: tiers.filter((_, i) => i !== index) }, "add-tier");
      const number = index + 1;
      const age = index ? `Tier ${number} starts after` : "Keep captured detail";
      const interval = index ? `Tier ${number} interval` : "Older interval";
      return html`
        ${field(`age-${index}`, `${age} (${seconds ? "seconds" : "hours"})`, tier.age, (age) => set({ ...tier, age }))}
        ${field(`interval-${index}`, `${interval} (${seconds ? "seconds" : "minutes"})`, tier.interval, (interval) =>
          set({ ...tier, interval }),
        )}
        <div>${action(`Remove tier ${number}`, `remove-${index}`, remove)}</div>`;
    })}
    <div>${action("Add tier", "add-tier", add, false, tiers.length >= maxTiers)}</div>
    <div>${chip("No scheduled expiry", expiry === null, toggleExpiry)}</div>
    ${
      expiry === null
        ? nothing
        : field("expiry", `Keep graph history (${seconds ? "seconds" : "days"})`, expiry, (expiry) =>
            update({ ...form, expiry }),
          )
    }`;
}

function sampling(view: View, draft: Draft) {
  return card(
    "Sampling",
    html`
      ${view.data.phases.map((phase) => {
        const local = sample(draft.schedule, phase, "pre_event");
        const inherit = draft.id !== null && local === undefined;
        const value = inherit ? sample(draft.base.workshop, phase, "pre_event") : local;
        return html`<div class="settings-page-capture-change" role="group" aria-label=${phases[phase]} data-phase=${phase}
          data-sampling=${typeof value === "object" ? value.interval_seconds : (value ?? "off")}>
          <strong>${phases[phase]}</strong>
          <p>${inherit ? "Inherit · " : nothing}${describe(value, true)}</p>
        </div>`;
      })}
      <p class="quiet">Set pre-event sampling for each state in the profile. Device and reading overrides take priority.</p>`,
    false,
  );
}

export function retentionEditor(view: View, page: RetentionEditor) {
  const { draft, form, custom } = page;
  const graph = form.kind === "graph";
  const select = (custom: boolean) => view.show({ ...page, custom, error: null });
  const { error, retention, unchanged } = changes(draft, form, custom, view.data.retention_options);
  const review = () => {
    if (error) return view.show({ ...page, error }, error.field);
    view.review(page, { ...proposal(draft), retention: retention() });
  };
  return html`${card(
    graph ? "History tiers" : names.pre_event,
    html`
      <p class="quiet">${draft.name} · Current: ${setting(form.kind, draft.base, draft.id)}</p>
      <div class="settings-page-capture-actions" role="group" aria-label="Source">
        ${chip(draft.id === null ? "Use release defaults" : "Inherit", !custom, () => select(false))}
        ${chip("Custom", custom, () => select(true))}
      </div>
      ${custom ? fields(view, page) : html`<p class="quiet">${draft.id === null ? "Follow release defaults." : "Follow workshop defaults, including future changes."}</p>`}
      ${problem(view)}
      ${consequence(form.kind)}
      <p class="quiet">These limits don’t change sampling. To stop new readings, set
        ${graph ? "Graph history" : "Pre-event"} sampling to Off in the profile.</p>
      <div class="settings-page-capture-actions">
        ${action(graph ? "Review" : "Review buffer", "review", review, true, unchanged)}
        ${action("Cancel", "cancel", view.back)}
      </div>`,
  )}${graph ? nothing : sampling(view, draft)}`;
}
