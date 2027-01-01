import { html, nothing, type TemplateResult } from "lit";
import type { SourceSettings } from "../../open/preview";
import type { ServerSlice } from "../../server/slice";
import { serverChoice } from "./server-slice";

function setting(title: string, value: string) {
  return html`<div class="slicer-page-setting"><dt class="slicer-page-caption">${title}</dt>
    <dd class="slicer-page-setting-value">${value}</dd></div>`;
}

export function sourceSettings(
  settings: SourceSettings | undefined,
  server: ServerSlice | undefined,
  source: string,
  hardware: TemplateResult,
) {
  const choice = server?.choices.selected;
  const native = choice?.settings.profiles;
  const rows = [
    ["Printer from file", settings?.printer],
    ["Build plate from file", settings?.surface],
    ["Server profile target", choice && `${choice.target.model} · ${choice.target.nozzle_microns / 1_000} mm`],
    ["Filament", native ? native.filaments.join(", ") : settings?.material],
    ["Process", native?.process ?? settings?.process],
  ] as const;
  return html`<section class="slicer-page-settings slicer-page-fades" aria-label="Settings">
    <h2 class="slicer-page-name">Settings</h2>
    <dl class="slicer-page-setting-list">${hardware}
      ${server?.choices.entries.length ? serverChoice(server) : setting("Slicer", "Not chosen")}
      ${rows.map(([title, value]) => (value ? setting(title, value) : nothing))}
    </dl>
    <p class="slicer-page-caption slicer-page-source">${source}</p>
  </section>`;
}
