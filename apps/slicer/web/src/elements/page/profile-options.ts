import { html, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { type Axis, type Option, optionName } from "../../profiles/offers";
import type { PersonalProfile } from "../../profiles/personal";

export function settingLink() {
  return html`<a class="link" href=${appHref("/settings?category=slicer")}>Settings → Slicer</a>`;
}

const reasons: Readonly<Record<string, string>> = {
  "none-enabled": "No browser engines enabled. You can keep editing.",
  "access-lost": "Your access changed. Reopen the model before using a browser engine.",
  disabled: "This browser engine is turned off.",
  printer: "No matching profile for this printer.",
  nozzle: "No matching profile for this nozzle.",
  missing: "The saved engine is missing.",
  build: "This exact build or profile is missing.",
  policy: "This engine isn’t allowed.",
  approval: "This build isn’t approved.",
  qualification: "This build isn’t verified for this target.",
  browser: "This browser can’t run this build.",
  material: "The filament slots don’t match this plate’s assignments.",
  "shared-global": "This would replace Global settings used by another plate.",
  conflict: "The chosen profile already has different exceptions. Restore its saved settings instead.",
  incompatible: "These edits can’t be kept on the chosen profile.",
  settings: "The profile can’t apply the current settings.",
  "outside-volume": "The plate doesn’t fit this profile’s build volume.",
  volume: "This build can’t preserve the original region. No flattened copy will be sliced.",
  localSettings: "This build can’t represent the original part or region overrides.",
  modifier: "Choose a build that supports the original modifier.",
  unavailable: "Couldn’t verify this exact build. If you’re offline, reconnect and retry.",
  selection: "The available build doesn’t match the saved selection.",
  "source-settings": "The source contains settings that can’t be represented safely.",
  unchanged: "This plate already uses those settings.",
};

export function reasonText(reason: string) {
  return reasons[reason] ?? "This browser profile is unavailable. Check the selected build and setup.";
}

export function control(title: string, label: string, open: (event: Event) => void, disabled: boolean) {
  return html`<div class="slicer-page-hardware-row">
    <span class="slicer-page-caption">${title}</span>
    <button type="button" class="chip slicer-page-hardware-open" aria-label=${`${title}: ${label}`}
      aria-haspopup="dialog" ?disabled=${disabled} @click=${open}>
      <span>${label}</span><span aria-hidden="true">⌄</span>
    </button>
  </div>`;
}

export function optionTitle(axis: Axis) {
  if (axis === "engine") return "Choose a browser engine";
  if (axis === "machine") return "Choose a printer profile";
  return axis === "process" ? "Global process profile" : `Filament ${axis + 1} profile`;
}

function details(option: Option) {
  const { profiles, target } = option.offer.native;
  return `${profiles.machine.id} · ${target.nozzleMicrons / 1000} mm · ${profiles.process.id} · ${profiles.filaments.map(({ id }) => id).join(", ")}`;
}

export function optionRows(axis: Axis, rows: readonly Option[], choose: (option: Option) => void) {
  return html`${rows.map(
    (option) => html`<button type="button" class="slicer-page-profile-option"
    @click=${() => choose(option)}>
    <strong>${optionName(option, axis)}</strong>
    <span class="slicer-page-caption">${details(option)}</span>
    <span class="slicer-page-caption">Read only · ${option.offer.selection.key.slice(0, 8)}</span>
    ${option.source ? html`<span>Source engine</span>` : nothing}
    ${option.suggested ? html`<span>Preferred for this printer</span>` : nothing}
  </button>`,
  )}`;
}

export function unavailableEngines(rows: readonly Option[]) {
  const reasons = new Set<string>();
  for (const { engine, reason } of rows) {
    if (reason) reasons.add(`${engine} · ${reasonText(reason)}`);
  }
  if (!reasons.size) return nothing;
  return html`${Array.from(reasons, (text) => html`<p class="slicer-page-caption">${text}</p>`)}
    ${settingLink()}`;
}

export function personalRows(entries: readonly PersonalProfile[], choose: (entry: PersonalProfile) => void) {
  if (!entries.length) return nothing;
  return html`<h3 class="slicer-page-name">Personal · This browser</h3>
    ${entries.map(
      (entry) => html`<button type="button" class="slicer-page-profile-option"
      @click=${() => choose(entry)}>${entry.name}</button>`,
    )}`;
}

export function profileReview(option: Option) {
  const { profiles, target, distribution, build } = option.offer.native;
  return html`<p>${option.engine} ${distribution.release} · ${build.packageVersion} · This device</p>
    <p>${profiles.machine.id} · ${target.nozzleMicrons / 1000} mm</p>
    <p>${profiles.process.id}</p>
    ${profiles.filaments.map((pin, slot) => html`<p>Filament ${slot + 1} · ${pin.id}</p>`)}`;
}

export function saveError(reason: string) {
  if (reason === "name") return "Enter a profile name of 1 to 100 characters.";
  if (reason === "duplicate") return "You already have a profile with this name. Choose a different name.";
  if (reason === "full") return "There’s no space for another personal profile.";
  return "Couldn’t save the profile. Check your session and browser storage.";
}
