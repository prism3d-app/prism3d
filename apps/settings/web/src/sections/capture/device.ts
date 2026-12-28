import { html, nothing } from "lit";
import { type SectionContext, settingsHref } from "../../../../../../shared/web/src/settings";
import { type Phase, phases, purposes } from "./api";
import { type Channel, readingLabel, seriesKey } from "./channels";
import { action, card, row, type View } from "./controls";
import { profileLabel } from "./display";
import {
  assigned,
  type DeviceDraft,
  devices,
  effectiveLabel,
  type OverrideDraft,
  readings,
  startOverride,
} from "./overrides";
import "./overrides.css";

export function captureLinks(settings: SectionContext | undefined) {
  const links = settings?.captureLinks;
  const prefix = settings?.ingressPath ?? "";
  return {
    devices: links?.devices === "/settings?category=devices" ? settingsHref(prefix, links.devices) : null,
    automations: links?.automations === "/automations" ? settingsHref(prefix, links.automations) : null,
  };
}

function context(view: View, channels: readonly Channel[]) {
  const names = new Set<string>();
  for (const { series, bindings } of channels) {
    const reading = view.labels.readingName(series);
    if (reading) names.add(reading);
    for (const binding of bindings) {
      const target = view.labels.targetName(series, binding);
      if (target) names.add(target);
    }
  }
  return names.size ? ` · ${[...names].join(" · ")}` : "";
}

export function deviceList(view: View) {
  const { edit, phases, purposes } = view.data;
  const first = phases[0];
  if (!first || !purposes.length) return nothing;
  const rows = Array.from(devices(view.data), ([key, device]) => {
    const { active, missing } = readings(view.data, device);
    const phase = active[0]?.phase ?? first;
    const profile = profileLabel(edit, assigned(edit, device)?.id ?? null);
    const detail = active.length ? `${active.length} registered` : "No active readings";
    const unavailable = missing.length ? ` · ${missing.length} unavailable` : "";
    const names = view.labels.deviceName(device) ? "" : context(view, active);
    return row(view, key, view.labels.device(device), `${profile} · ${detail}${unavailable}${names}`, () =>
      view.show({ kind: "device", draft: { base: edit, device, phase } }, "heading"),
    );
  });
  if (!rows.length) return nothing;
  return card(
    "Devices",
    html`
    <p class="quiet">Review effective values before changing a device or reading.</p>
    ${rows}
  `,
    false,
  );
}

function states(view: View, draft: DeviceDraft) {
  const change = (phase: Phase) => view.show({ kind: "device", draft: { ...draft, phase } });
  return html`<div role="group" aria-label="State" class="settings-page-capture-actions">
    ${view.data.phases.map(
      (phase) => html`
      <button type="button" class="chip" aria-pressed=${phase === draft.phase}
        @click=${() => change(phase)}>${phases[phase]}</button>`,
    )}
  </div>`;
}

function reading(view: View, draft: DeviceDraft, channel: Channel) {
  const { phase, base } = draft;
  const name = view.labels.readingName(channel.series);
  const label = name ?? readingLabel(channel.series);
  const settings = view.data.purposes.map((purpose) => {
    const value = channel.effective.find((cell) => cell.phase === phase && cell.purpose === purpose);
    if (!value) return html`<p class="quiet" data-state="unavailable">${purposes[purpose]} unavailable</p>`;
    const key = `${seriesKey(channel.series)}-${purpose}`;
    const open = () =>
      view.show({ kind: "override", draft: startOverride(base, channel, phase, purpose, "series") }, "heading");
    const title = name ? `${name} · ${purposes[purpose]}` : purposes[purpose];
    return row(view, key, title, effectiveLabel(base, value), open, value);
  });
  return html`<div class="settings-page-reading" role="group" aria-label=${label}>
    <h3>${label}</h3>
    <p class="quiet">Current state: ${phases[channel.phase]}${channel.bindings.map((binding) => {
      const target = view.labels.targetName(channel.series, binding);
      return target ? ` · ${target}` : nothing;
    })}</p>
    ${settings}
  </div>`;
}

export function deviceView(view: View, draft: DeviceDraft) {
  const { device, base } = draft;
  const { active, missing } = readings(view.data, device);
  const profile = assigned(base, device);
  const help = view.links.devices;
  const name = view.labels.deviceName(device);
  return html`${card(
    name ?? `Device ${device.device}`,
    html`
    ${name ? nothing : html`<p class="quiet">Source ${device.source} · Generation ${device.generation}</p>`}
    ${active.length ? states(view, draft) : nothing}
    ${active.map((channel) => reading(view, draft, channel))}
    ${
      !active.length || missing.length
        ? html`
      <div role="status" data-state="unavailable">
        ${missing.map(({ series }) => html`<p>${readingLabel(series)}</p>`)}
        Reading unavailable. Missing data isn’t zero. Check the source and binding; no other reading replaces it.
      </div>`
        : nothing
    }
    <div class="settings-page-capture-actions">
      ${action("Back", "back", view.back, true)}
      ${help ? html`<a class="link-chip" href=${help}>Devices</a>` : nothing}
    </div>
  `,
  )}
  ${
    active.length
      ? card(
          "Which setting wins?",
          html`
    <p class="quiet">Each state and purpose resolves separately, in this order.</p>
    <div class="settings-page-capture-change"><h3>1 · This reading</h3>Only the selected channel</div>
    <div class="settings-page-capture-change"><h3>2 · This device</h3>Overrides the assigned profile</div>
    <div class="settings-page-capture-change"><h3>3 · Assigned profile</h3>${profileLabel(base, profile?.id ?? null)}</div>
    <div class="settings-page-capture-change"><h3>4 · Workshop default</h3>Unset means off</div>
  `,
          false,
        )
      : nothing
  }`;
}

export function returnToDevice(draft: OverrideDraft) {
  const {
    base,
    channel: { series },
    choice: { phase, purpose },
  } = draft;
  return { draft: { base, device: series.device, phase }, focus: `${seriesKey(series)}-${purpose}` };
}

export function bindings(view: View, channel: Channel) {
  return channel.bindings.map(
    (binding) => html`<p class="settings-page-capture-detail">${view.labels.binding(channel.series, binding)}</p>`,
  );
}
