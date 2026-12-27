import { html, nothing } from "lit";
import type { Capture, Edit, Profile, ProfileId } from "./api";
import { type Channel, type Device, deviceKey, deviceLabel, readingLabel, targetLabel } from "./channels";
import { action, card, problem, type View } from "./controls";
import "./assignment.css";

interface Candidate {
  readonly device: Device;
  readonly channels: readonly Channel[];
  readonly current: ProfileId | null;
}

export interface AssignmentDraft {
  readonly base: Edit;
  readonly trigger: string;
  readonly remove: boolean;
  readonly profile: Profile;
  readonly candidates: readonly Candidate[];
  readonly selected: ReadonlySet<string>;
}

export interface Receipt {
  readonly title: string;
  readonly trigger: string;
  readonly devices: readonly Device[];
}

function candidates({ channels, edit }: Capture, profile: Profile, remove: boolean): Candidate[] {
  const readings = Map.groupBy(channels, ({ series }) => deviceKey(series.device));
  const devices = new Map(channels.map(({ series }) => [deviceKey(series.device), series.device]));
  const assigned = new Map(edit.assignments.map((row) => [deviceKey(row.device), row.profile]));
  // A retired generation may still be unassigned, never moved to a new profile.
  for (const { device } of edit.assignments) devices.set(deviceKey(device), device);
  for (const { device } of edit.devices) devices.set(deviceKey(device), device);
  for (const { series } of edit.series) devices.set(deviceKey(series.device), series.device);
  return [...devices].flatMap(([key, device]) => {
    const current = assigned.get(key) ?? null;
    if ((current === profile.id) !== remove) return [];
    return [{ device, channels: readings.get(key) ?? [], current }];
  });
}

export function profileLabel(edit: Edit, id: ProfileId | null) {
  if (id === null) return "Unassigned";
  const name = edit.profiles.find((profile) => profile.id === id)?.name;
  return name ? `${name} (${id})` : id;
}

export function assignmentActions(view: View, profile: Profile, count: number) {
  const duplicate = view.data.edit.profiles.some((row) => row.name === profile.name && row.id !== profile.id);
  const launch = (remove: boolean) => {
    const trigger = `${remove ? "remove" : "assign"}-${profile.id}`;
    const name = duplicate ? profileLabel(view.data.edit, profile.id) : profile.name;
    const title = `${remove ? "Unassign" : "Assign"} ${name}`;
    const open = () => {
      const draft: AssignmentDraft = {
        base: view.data.edit,
        trigger,
        remove,
        profile,
        candidates: candidates(view.data, profile, remove),
        selected: new Set(),
      };
      view.show({ kind: "assign", draft }, "heading");
    };
    return action(title, trigger, open);
  };
  return html`<div class="settings-page-capture-actions">
    ${launch(false)}${count ? launch(true) : nothing}
  </div>`;
}

function chosen({ candidates, selected }: AssignmentDraft) {
  return candidates.filter(({ device }) => selected.has(deviceKey(device)));
}

function proposal(draft: AssignmentDraft): Edit {
  const { base, remove, profile, selected } = draft;
  const assignments = base.assignments.flatMap((row) => {
    if (!selected.has(deviceKey(row.device))) return [row];
    return remove ? [] : [{ ...row, profile: profile.id }];
  });
  for (const { device, current } of chosen(draft)) {
    if (current === null) assignments.push({ device, profile: profile.id });
  }
  return { ...base, assignments };
}

export function deviceCount(count: number) {
  return `${count} ${count === 1 ? "device" : "devices"}`;
}

function option(view: View, draft: AssignmentDraft, candidate: Candidate, index: number) {
  const { device, channels } = candidate;
  const key = deviceKey(device);
  const toggle = () => {
    const selected = new Set(draft.selected);
    if (selected.has(key)) selected.delete(key);
    else selected.add(key);
    view.show({ kind: "assign", draft: { ...draft, selected } });
  };
  return html`<label class="checkbox">
    <input type="checkbox" .checked=${draft.selected.has(key)} @change=${toggle}
      aria-describedby=${`${view.prefix}-before-${index}`}
      ?disabled=${!draft.remove && !channels.length}>
    <span>${deviceLabel(device)}</span>
  </label>`;
}

function before(draft: AssignmentDraft, candidate: Candidate, id: string) {
  const { device, channels, current } = candidate;
  const overrides = channels.flatMap((channel) =>
    channel.effective.filter(({ origin }) => origin === "series" || origin === "device"),
  );
  return html`<div class="settings-page-capture-change">
    <p class="settings-page-capture-identity">${deviceLabel(device)}</p>
    <div id=${id}>
    <strong>${profileLabel(draft.base, current)}</strong>
    ${
      channels.length
        ? channels.map(
            ({ series, bindings }) => html`<p>${readingLabel(series)}</p>
          <p class="settings-page-capture-identity">${bindings.map(({ resource }) => targetLabel(resource)).join(" · ") || "No binding"}</p>`,
          )
        : html`<p data-state="inactive">Readings unavailable. Can’t assign this generation.</p>`
    }
    ${overrides.length ? html`<p>Overridden settings: ${overrides.length} · Off: ${overrides.filter(({ sampling }) => sampling === "off").length}</p>` : nothing}
    </div>
  </div>`;
}

export function assignment(view: View, draft: AssignmentDraft) {
  const { selected, remove, candidates, profile } = draft;
  const eligible = candidates.filter(({ channels }) => remove || channels.length);
  const all = selected.size === eligible.length;
  const toggleAll = () => {
    const selected = new Set(all ? [] : eligible.map(({ device }) => deviceKey(device)));
    view.show({ kind: "assign", draft: { ...draft, selected } });
  };
  const review = () => view.review({ kind: "assign", draft }, proposal(draft));
  return html`${card(
    `${remove ? "Unassign" : "Assign"} ${profile.name}`,
    html`
      <p class="settings-page-capture-identity">Profile ${profile.id}</p>
      <p class="quiet">Select devices for one change. Device and reading overrides stay in place.</p>
      ${problem(view)}
      ${
        eligible.length
          ? html`<div>${action(all ? "Clear selection" : "Select all", "all", toggleAll)}</div>`
          : html`<p class="quiet">No other registered devices are available.</p>`
      }
      ${candidates.map((candidate, index) => option(view, draft, candidate, index))}
      <p role="status" aria-atomic="true" data-selected=${selected.size}>${selected.size} of ${eligible.length} available devices selected</p>
      <div class="settings-page-capture-actions">
        ${action(`Review ${deviceCount(selected.size)}`, "review", review, true, !selected.size)}
        ${action("Cancel", "cancel", view.back)}
      </div>`,
  )}${card(
    "Before assignment",
    html`
    <p class="quiet">Assignments follow the selected source and generation, not a reused name.</p>
    ${candidates.map((candidate, index) => before(draft, candidate, `${view.prefix}-before-${index}`))}`,
    false,
  )}`;
}

export function assignmentSummary(draft: AssignmentDraft) {
  return html`<p class="quiet">${draft.remove ? "Remove" : "Assign"} ${profileLabel(draft.base, draft.profile.id)}</p>
  ${chosen(draft).map(
    ({ device, current, channels }) => html`
    <div class="settings-page-capture-change">
      <strong>${profileLabel(draft.base, current)} → ${draft.remove ? "Unassigned" : draft.profile.name}</strong>
      <p class="settings-page-capture-identity">${deviceLabel(device)}</p>
      ${channels.length ? nothing : html`<p>Readings unavailable</p>`}
    </div>`,
  )}`;
}

export function receipt(draft: AssignmentDraft): Receipt {
  return {
    title: `${draft.profile.name} ${draft.remove ? "unassigned" : "assigned"}`,
    trigger: draft.trigger,
    devices: chosen(draft).map(({ device }) => device),
  };
}

export function applied(view: View, result: Receipt) {
  return card(
    result.title,
    html`
    <p role="status" data-state="saved" data-updated=${result.devices.length}>
      ${deviceCount(result.devices.length)} updated together. No previous gaps were filled.
    </p>
    ${result.devices.map((device) => html`<div class="settings-page-capture-change">${deviceLabel(device)}</div>`)}
    <div>${action("Done", "done", view.back, true)}</div>`,
  );
}
