import { ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import {
  type FittedByPrinter,
  type FittedPart,
  type FittedVisit,
  fittedPartsResource,
} from "../../fleet-data/fitted-parts";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
import type { Printer } from "../../fleet-data/printers";
import "./fitted-parts.css";

export class FittedParts {
  private readonly parts: ResourceController<ReadAnswer<FittedByPrinter>>;
  private watching = false;

  constructor(private readonly host: LitElement) {
    this.parts = new ResourceController(host);
  }

  observe(watching: boolean) {
    if (this.watching === watching) return;
    this.watching = watching;
    this.parts.use(runtimeFor(this.host.ownerDocument), watching ? fittedPartsResource : undefined);
  }

  render(printer: Printer | undefined) {
    if (!printer) return nothing;
    const data = readyData(this.parts.value);
    if (!data) return nothing;
    const fitted = data.get(printer.id) ?? [];
    const extrusion = fittedExtrusion(fitted);
    const plates = fitted.filter(({ kind }) => kind === "plate");
    return html`<section class="printers-card-fitted" aria-label="Fitted">
      <button type="button" class="printers-card-fitted-heading link" aria-label=${`Fitted parts for ${printer.name}`}
        @click=${(event: Event) => this.open(printer, event)}>Fitted</button>
      <dl class="printers-card-fitted-parts">
        ${fittedNames(extrusion.label, extrusion.parts)}
        ${fittedNames("Plate", plates)}
      </dl>
    </section>`;
  }

  private open({ id, name, model }: Printer, { currentTarget }: Event) {
    if (!(currentTarget instanceof HTMLButtonElement)) return;
    const detail: FittedVisit = { printer: { id, name, model: model.id }, opener: currentTarget };
    this.host.dispatchEvent(new CustomEvent("printers-fitted-open", { detail, bubbles: true, composed: true }));
  }
}

function fittedExtrusion(fitted: readonly FittedPart[]) {
  const nozzles = fitted.filter(({ kind }) => kind === "nozzle");
  if (nozzles.length) return { label: "Nozzle", parts: nozzles };
  const hotends = fitted.filter(({ kind }) => kind === "hotend");
  return { label: hotends.length ? "Hotend" : "Nozzle", parts: hotends };
}

function fittedNames(label: string, parts: readonly FittedPart[]) {
  if (parts.length > 1) return parts.map((part) => fittedName(`${label} · ${part.position}`, part.name));
  return fittedName(label, parts[0]?.name ?? "Not recorded");
}

function fittedName(label: string, name: string) {
  return html`<div class="printers-card-fitted-part">
    <dt class="printers-card-fitted-kind">${label}</dt>
    <dd class="printers-card-fitted-names">${name}</dd>
  </div>`;
}
