import { html } from "lit";
import type { StepRefused } from "../../open/worker-messages";
import type { StepInspection } from "../../step/inspection";
import type { StepImportState } from "../page/step-import";
import picture from "./case-and-lid.svg?url&no-inline";
import "./step-card.css";

const refusal: Readonly<Record<StepRefused, string>> = {
  damaged: "The file is damaged. Export it again, or choose another file.",
  "no-solids":
    "Its surfaces don’t close into a solid, so there is nothing to add to or cut. In the app that made it, join the surfaces into a solid and export it again.",
  "too-large": "The file has too much geometry or is too large for CAD to read in this browser.",
  unreadable: "The file could not be read. Choose it again, or choose another file.",
  unsafe:
    "The file refers to data outside it or isn’t a self-contained STEP file. Export it as a single STEP file and try again.",
  failed: "CAD had a problem reading the file. Try again, or choose another file.",
};

const unitNames: Readonly<Record<string, string>> = {
  mm: "Millimeters",
  cm: "Centimeters",
  dm: "Decimeters",
  m: "Meters",
  km: "Kilometers",
  µm: "Micrometers",
  nm: "Nanometers",
  inch: "Inches",
  inches: "Inches",
  foot: "Feet",
  feet: "Feet",
};
const number = new Intl.NumberFormat("en", { maximumSignificantDigits: 6, useGrouping: false });
const list = new Intl.ListFormat("en");
// Keep the compact summary readable for large assemblies; the editor lists every body.
const PART_EXAMPLES = 3;

function details({ units, sizeMm, names }: StepInspection) {
  const [one] = units;
  const unit =
    units.length > 1
      ? "Mixed units, set in the file"
      : one
        ? `${Object.hasOwn(unitNames, one) ? unitNames[one] : one}, set in the file`
        : "Not identified in the file";
  const named = names.filter((name) => name !== null);
  const parts = named.length
    ? `${list.format(named.slice(0, PART_EXAMPLES))}${named.length > PART_EXAMPLES ? "…" : ""}, `
    : "";
  return html`
    <dl class="cad-start-step-details">
      <dt class="cad-start-step-term">Units</dt><dd class="cad-start-step-value" data-step-units=${units.length > 1 ? "mixed" : (one ?? "unknown")}>${unit}</dd>
      <dt class="cad-start-step-term">Size</dt><dd class="cad-start-step-value" data-step-size>${sizeMm.map((size) => number.format(size)).join(" × ")} mm</dd>
      <dt class="cad-start-step-term">Parts</dt><dd class="cad-start-step-value" data-step-parts=${names.length}>${parts}${names.length} ${names.length === 1 ? "solid" : "solids"}</dd>
    </dl>`;
}

function action(type: "cad-step-cancel" | "cad-step-accept") {
  return (event: Event) => event.currentTarget?.dispatchEvent(new Event(type, { bubbles: true }));
}

const cancel = action("cad-step-cancel");
const accept = action("cad-step-accept");

export function stepKey(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  event.preventDefault();
  cancel(event);
}

export function focusImport(host: HTMLElement, step: StepImportState | undefined, previous: unknown) {
  if (!step && !previous) return;
  const selector = step?.phase === "reading" ? "h2" : step ? '[data-action="primary"]' : "[data-from-device]";
  host.querySelector<HTMLElement>(selector)?.focus();
}

export function importCard(step: StepImportState, choose: () => void) {
  const title = (label: string) => html`<h2 class="cad-start-title" id="cad-start-title" tabindex="-1">${label}</h2>`;
  const back = (label: string) =>
    html`<button type="button" data-action="secondary" @click=${cancel}>${label}</button>`;
  if (step.phase === "reading")
    return html`
    ${title("Reading file…")}
    <p class="cad-start-note">${step.name}　/　From this device</p>
    <progress class="cad-start-progress" aria-label="Reading ${step.name}"></progress>
    ${back("Cancel")}`;
  if (step.phase === "refused")
    return html`
    <div class="cad-start-refused" role="alert" data-error=${step.reason}>
      ${title(step.reason === "no-solids" ? `${step.name} has no solid.` : `${step.name} can’t be opened.`)}
      <p class="cad-start-note">${refusal[step.reason]}</p>
    </div>
    <div class="cad-start-choices">
      <button type="button" data-action="primary" @click=${choose}>Choose another file</button>
      ${back("Back to start")}
    </div>`;
  return html`
    <div class="cad-start-picture" aria-hidden="true"><img src=${picture} alt="" width="139" height="128" /></div>
    ${title(`Import ${step.name}`)}
    ${details(step.inspection)}
    <p class="cad-start-step-about">The original becomes a fixed first step. New steps can add to it or cut it, but its own
      sizes can’t be changed. Steps from the app that made it aren’t included. The file stays as it is, and you save a
      Prism3D .cad design.</p>
    <div class="cad-start-choices">
      <button type="button" data-action="primary" @click=${accept}>Edit on top</button>
      ${back("Cancel")}
    </div>`;
}
