import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";
import type { CatalogModel, PointMm } from "../../physical-target/catalog";
import {
  type PhysicalTargetSelection,
  selectPrinter,
  targetModel,
  targetOption,
} from "../../physical-target/selection";
import { nozzleChoices, selectedNozzle } from "../../profiles/generic";
import { chooseNozzle, choosePrinter, chooseSurface, nozzleSize, type PrinterFilter } from "./hardware-choices";
import { PartDialog } from "./part-dialog-host";
import "./hardware.css";

type HardwareModel = Pick<OpenModel, "physicalTarget" | "setPhysicalTarget">;

function row(title: string, label: string, disabled: boolean, open: (event: Event) => void) {
  return html`<div class="slicer-page-hardware-row">
    <dt class="slicer-page-caption">${title}</dt>
    <dd class="slicer-page-setting-value">
      <button type="button" class="chip slicer-page-hardware-open" aria-label=${`${title}: ${label}`} aria-haspopup="dialog"
        ?disabled=${disabled} @click=${open}><span>${label}</span><span aria-hidden="true">⌄</span></button>
    </dd>
  </div>`;
}

/** The dialog is transient; the committed setup and its history belong to the document. */
export class HardwareControls {
  readonly #dialog: PartDialog;
  #cleared: { readonly target: PhysicalTargetSelection; readonly text: string } | undefined;

  constructor(host: HTMLElement) {
    this.#dialog = new PartDialog(host, this.#close);
    this.#dialog.element.setAttribute("data-hardware-picker", "");
  }

  #close = () => this.#dialog.close();

  clear() {
    this.#close();
    this.#cleared = undefined;
  }

  #apply(model: HardwareModel, target: PhysicalTargetSelection | null) {
    model.setPhysicalTarget(target);
    this.#close();
  }

  #printer(model: HardwareModel, bed: readonly PointMm[] | undefined, event: Event) {
    const prior = model.physicalTarget;
    const select = (printer: CatalogModel) => {
      const next = selectPrinter(printer, prior);
      const cleared = [
        prior?.surfaceId && !next.surfaceId ? "build plate" : "",
        prior?.nozzleId && !next.nozzleId ? "nozzle" : "",
      ].filter(Boolean);
      if (model.setPhysicalTarget(next) && cleared.length) {
        this.#cleared = {
          target: next,
          text: `Choose ${cleared.join(" and ")} again for this printer. Undo to restore the previous setup.`,
        };
      }
      this.#close();
    };
    const show = (filter: PrinterFilter, opener?: Event): void =>
      this.#dialog.show(
        "Choose a printer",
        choosePrinter(filter, bed, prior?.modelId, show, select, this.#close),
        opener,
      );
    show({ query: "", brandId: null }, event);
  }

  #nozzle(model: HardwareModel, printer: CatalogModel, target: PhysicalTargetSelection, event: Event) {
    const nozzles = nozzleChoices(printer);
    const apply = (nozzleId: string | null) => this.#apply(model, { ...target, nozzleId });
    const show = (size: number | undefined, opener?: Event): void =>
      this.#dialog.show("Nozzle", chooseNozzle(nozzles, size, target.nozzleId, show, apply, this.#close), opener);
    show(selectedNozzle(target)?.diameterMicrons, event);
  }

  render(model: HardwareModel, disabled: boolean, bed?: readonly PointMm[]) {
    const target = model.physicalTarget;
    const printer = targetModel(target?.modelId);
    const surface = targetOption(printer?.surfaces, target?.surfaceId);
    const nozzle = selectedNozzle(target);
    const findPrinter = (event: Event) => this.#printer(model, bed, event);
    const findSurface = (event: Event) => {
      if (!printer || !target) return;
      const apply = (surfaceId: string | null) => this.#apply(model, { ...target, surfaceId });
      this.#dialog.show("Build plate", chooseSurface(printer.surfaces, target.surfaceId, apply, this.#close), event);
    };
    const findNozzle = (event: Event) => {
      if (printer && target) this.#nozzle(model, printer, target, event);
    };
    const cleared = this.#cleared;
    return html`
      ${row("Printer", printer?.name ?? (target ? "Not in the catalog" : "Choose a printer"), disabled, findPrinter)}
      ${row("Build plate", surface?.name ?? componentLabel(printer, target?.surfaceId), disabled || !printer, findSurface)}
      ${row(
        "Nozzle",
        nozzle
          ? `${nozzleSize(nozzle.diameterMicrons)} · ${nozzle.material ?? nozzle.name}`
          : componentLabel(printer, target?.nozzleId),
        disabled || !printer,
        findNozzle,
      )}
      ${
        target
          ? html`<div class="slicer-page-hardware-source"><dt class="slicer-page-caption">Hardware</dt>
        <dd class="slicer-page-setting-value">Chosen here
          <button type="button" class="chip slicer-page-hardware-reset" ?disabled=${disabled} @click=${() => this.#apply(model, null)}>Reset hardware</button>
          ${matches(cleared?.target, target) ? html`<p role="status">${cleared?.text}</p>` : nothing}
        </dd></div>`
          : nothing
      }`;
  }
}

function matches(left: PhysicalTargetSelection | undefined, right: PhysicalTargetSelection) {
  return left?.modelId === right.modelId && left.surfaceId === right.surfaceId && left.nozzleId === right.nozzleId;
}

function componentLabel(printer: CatalogModel | undefined, id: string | null | undefined) {
  if (!printer) return "Choose a printer first";
  return id == null ? "Not chosen" : "Not in the catalog for this printer";
}
