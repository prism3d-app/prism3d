import { html, nothing, type TemplateResult } from "lit";
import type { OpenModel } from "../../open/open-model";
import type { SourceSettings } from "../../open/preview";
import type { ServerSlice } from "../../server/slice";
import { type Profile, serverName } from "../../server/wire";
import type { Height, Panels } from "./panels";
import type { PlacementControls } from "./placement-controls";
import type { ProcessPanel } from "./process-panel";
import { settingLink } from "./profile-options";
import type { ProfilePicker } from "./profile-picker";
import { missingProfile, projectFilament } from "./project-filament";
import { serverChoice } from "./server-slice";
import "./print-settings.css";

function setting(title: string, value: string, full?: boolean) {
  return html`<div class=${full === undefined ? "slicer-page-setting" : "slicer-page-profile-item"} ?data-full=${full}><dt class="slicer-page-caption">${title}</dt>
    <dd class="slicer-page-setting-value">${value}</dd></div>`;
}

function target({ target }: Profile) {
  return `${target.model} · ${target.nozzle_microns / 1_000} mm`;
}

export function setup(
  settings: SourceSettings | undefined,
  server: ServerSlice | undefined,
  hardware: TemplateResult,
  browser: boolean,
  picker?: ProfilePicker,
  editor?: { readonly model: OpenModel; readonly readOnly: boolean },
) {
  const profiles = picker?.setup() ?? nothing;
  return html`<section class="slicer-page-panel slicer-page-setup slicer-page-fades" aria-label="Setup">
    <h2 class="slicer-page-subtitle">Setup</h2>
    <span class="slicer-page-caption">Manual setup · No printer connection needed</span>
    <dl class="slicer-page-setting-list">${hardware}</dl>
    ${browser || !editor ? nothing : projectFilament(editor.model, editor.readOnly)}
    ${slicing(profiles, browser, server)}
    <dl class="slicer-page-setting-list">
      ${settings?.printer ? setting("Printer from file", settings.printer) : nothing}
      ${settings?.surface ? setting("Build plate from file", settings.surface) : nothing}
    </dl>
  </section>`;
}

function slicing(profiles: TemplateResult | typeof nothing, browser: boolean, server: ServerSlice | undefined) {
  return html`<h3 class="slicer-page-name">Slicing</h3>
    ${profiles}
    ${profiles === nothing && browser ? html`<p class="slicer-page-caption">Saved browser profile · This device. ${settingLink()}</p>` : nothing}
    ${!browser && (profiles === nothing || server?.choices.entries.length) ? serverSetup(server, profiles !== nothing) : nothing}`;
}

function serverSetup(server: ServerSlice | undefined, separate: boolean) {
  const choice = server?.choices.selected;
  return html`
    <dl class="slicer-page-setting-list">
      ${setting(separate ? "Server engine" : "Engine", choice ? serverName[choice.server] : "Not chosen")}
      ${choice ? setting("Run on", "Prism3D server") : nothing}
      ${choice ? setting("Server profile target", target(choice)) : nothing}
      ${choice?.settings.profiles.filaments.map((name, index) => setting(`Filament ${index + 1}`, name))}
    </dl>
    ${
      choice
        ? nothing
        : html`<p class="slicer-page-caption">${
            server?.choices.entries.length
              ? "Choose a server profile in Print settings."
              : html`No engine selected. Edit and save settings with a matching profile. Choose an engine to slice. ${settingLink()}`
          }</p>`
    }`;
}

function profileDetails(choice: Profile, full: boolean) {
  const { profiles } = choice.settings;
  return html`${setting("Process", profiles.process, full)}
    ${setting("Server profile target", target(choice), full)}
    ${setting("Filament", profiles.filaments.join(", "), full)}
    ${full ? setting("Engine build", `${serverName[choice.server]} · ${choice.version}`, true) : nothing}
    ${full ? setting("Printer profile", profiles.printer, true) : nothing}`;
}

function summary(choice: Profile | undefined, settings: SourceSettings | undefined, full: boolean) {
  const source = !choice || full ? settings : undefined;
  return html`<dl class="slicer-page-profile-summary" ?data-full=${full}>
    ${choice ? profileDetails(choice, full) : nothing}
    ${source?.process ? setting("Process from file", source.process, full) : nothing}
    ${source?.material ? setting("Filament from file", source.material, full) : nothing}
  </dl>`;
}

function selectedParts(selection: PlacementControls["summary"]) {
  if (!selection) return nothing;
  const selected = selection.selectionCount === 1 ? selection.selectionTitle : `${selection.selectionCount} parts`;
  return html`<p class="slicer-page-caption slicer-page-selection">Selected: <bdi>${selected}</bdi></p>`;
}

const heights: Record<Height, string> = { collapsed: "Collapse", standard: "Standard", full: "Full" };

type Controls = ReturnType<ProcessPanel["controls"]>;

function profileBar(panel: Controls | undefined, server: ServerSlice | undefined) {
  if (panel?.offline) return html`${panel.bar}${server?.choices.entries.length ? serverChoice(server) : nothing}`;
  if (panel && panel.content !== nothing)
    return panel.bar !== nothing
      ? panel.bar
      : html`<span class="slicer-page-caption">Browser profile · This device</span>`;
  return html`<span class="slicer-page-scope">Global</span>
    ${server?.choices.entries.length ? serverChoice(server) : html`<span class="slicer-page-caption">No profile chosen</span>`}`;
}

function serverNotice(offline: boolean | undefined, choice: Profile | undefined) {
  return offline && choice
    ? html`<p class="slicer-page-caption">Server slicing uses its own fixed profile, not these settings.</p>`
    : nothing;
}

function noMatch(model: OpenModel, choice: Profile | undefined) {
  if (choice && !model.printSetup) return nothing;
  return html`<div class="slicer-page-hardware-source" role="status" data-no-profile>
    <strong>No profile fits this setup</strong><p>${missingProfile(model)}</p></div>`;
}

export function printSettings(
  model: OpenModel,
  panels: Panels,
  settings: SourceSettings | undefined,
  server: ServerSlice | undefined,
  selection: PlacementControls["summary"],
  actions: TemplateResult | typeof nothing,
  panel: Controls | undefined,
) {
  const full = panels.height === "full";
  const choice = server?.choices.selected;
  const process = panel?.content ?? nothing;
  return html`<section class="slicer-page-print" aria-label="Print settings" ?data-full=${full}>
    ${actions}
    ${panel?.status}
    <header class="slicer-page-print-header">
      <h2 class="slicer-page-subtitle">Print settings</h2>
      ${profileBar(panel, server)}
      <div class="slicer-page-heights" role="group" aria-label="Print settings height">
        ${full ? html`<button type="button" class="chip" data-return-model @click=${panels.returnToModel}>Return to model</button>` : nothing}
        ${(["collapsed", "standard", "full"] as const).map(
          (height) =>
            html`<button type="button" class="chip slicer-page-height" data-height=${height} aria-pressed=${panels.height === height}
            @click=${() => panels.resize(height)}>${heights[height]}</button>`,
        )}
      </div>
    </header>
    ${
      panels.height === "collapsed"
        ? nothing
        : process !== nothing
          ? html`${process}${selectedParts(selection)}
            ${serverNotice(panel?.offline, choice)}`
          : html`
      ${selectedParts(selection)}
      ${summary(choice, settings, full)}
      ${noMatch(model, choice)}
    `
    }
  </section>`;
}
