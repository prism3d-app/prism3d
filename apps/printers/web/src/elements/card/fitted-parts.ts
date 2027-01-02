import { ResourceController, runtimeFor } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import { type FittedByPrinter, fittedPartsResource } from "../../fleet-data/fitted-parts";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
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

  render(id: string | undefined, expanded: boolean) {
    if (!id) return nothing;
    const data = readyData(this.parts.value);
    if (!data) return nothing;
    const fitted = data.get(id) ?? [];
    const nozzles = fitted.filter(({ kind }) => kind === "nozzle");
    const extrusion = nozzles.length ? nozzles : fitted.filter(({ kind }) => kind === "hotend");
    const plates = fitted.filter(({ kind }) => kind === "plate");
    if (!expanded && !extrusion.length && !plates.length) return nothing;
    const label = nozzles.length || !extrusion.length ? "Nozzle" : "Hotend";
    return html`<section class="printers-card-fitted" aria-label="Fitted">
      <p class="printers-card-fitted-heading">Fitted</p>
      <dl class="printers-card-fitted-parts">
        ${fittedNames(label, extrusion)}${fittedNames("Plate", plates)}
      </dl>
    </section>`;
  }
}

function fittedNames(label: string, parts: readonly { name: string }[]) {
  return html`<div class="printers-card-fitted-part">
    <dt class="printers-card-fitted-kind">${parts.length > 1 ? `${label}s` : label}</dt>
    <dd class="printers-card-fitted-names">${parts.length ? parts.map(({ name }) => name).join(" · ") : "Not recorded"}</dd>
  </div>`;
}
