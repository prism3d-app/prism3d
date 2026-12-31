import { html, nothing } from "lit";
import type { SourceSettings } from "../../open/preview";
import type { ServerSlice } from "../../server/slice";
import { serverChoice } from "./server-slice";

export function sourceSettings(settings: SourceSettings | undefined, server: ServerSlice | undefined, source: string) {
  const choice = server?.choices.selected;
  const native = choice?.settings.profiles;
  const rows = [
    ["Printer", choice ? `${choice.target.model} · ${choice.target.nozzle_microns / 1_000} mm` : settings?.printer],
    ["Build plate", choice ? "Set by the server profile" : settings?.surface],
    ["Filament", native ? native.filaments.join(", ") : settings?.material],
    ["Process", native?.process ?? settings?.process],
  ];
  return html`<section class="slicer-page-settings slicer-page-fades" aria-label="Settings">
    <h2 class="slicer-page-name">Settings</h2>
    <dl class="slicer-page-setting-list">${server ? serverChoice(server) : nothing}${rows.map(
      ([title, value]) =>
        html`<div class="slicer-page-setting"><dt class="slicer-page-caption">${title}</dt><dd class="slicer-page-setting-value">${value ?? "Not supplied"}</dd></div>`,
    )}</dl>
    <p class="slicer-page-caption slicer-page-source">${source}</p>
  </section>`;
}
