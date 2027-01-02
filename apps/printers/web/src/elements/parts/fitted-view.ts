import { html, nothing, type TemplateResult } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import type { FittedPrinter } from "../../fleet-data/fitted-parts";
import type { ListedPart } from "./individual-api";
import { returnLabel } from "./individual-move";
import { partKinds } from "./part-kinds";
import type { PlateChoices } from "./plate-choices";
import { partUsage } from "./wear-view";

export function fittedLayout(title: string, close: () => void, busy: boolean, content: TemplateResult) {
  return html`<header class="printers-parts-heading">
    <div class="printers-parts-caption">
      <h1>Printers</h1><p class="printers-parts-muted">A live view of the machines in your workshop.</p>
    </div>
    <button class="link" type="button" ?disabled=${busy} @click=${close}>‹ All printers</button>
  </header>
  <section class="printers-parts-card printers-parts-fitted" aria-label=${title} aria-busy=${busy ? "true" : "false"}>
    <h2 class="printers-parts-title" tabindex="-1" data-fitted-title>${title}</h2>
    ${content}
  </section>`;
}

type Actions = {
  readonly close: () => void;
  readonly choose?: () => void;
};

function sourceLabel(source: ListedPart["fitted_source"], authors: ReadonlyMap<string, string> | undefined) {
  if (!source) return "Source not recorded";
  if (source.kind === "printer") return "Reported by the printer";
  if (source.kind === "factory") return "Came with the printer";
  return `Chosen by ${authors?.get(source.profile_id) ?? "a person"}`;
}

export function fittedOverview(
  parts: readonly ListedPart[],
  doc: Document,
  actions: Actions,
  choices: PlateChoices | undefined,
  canEdit: boolean,
  authors: ReadonlyMap<string, string> | undefined,
) {
  const rows = parts.map((part) =>
    fittedRow(part, authors, choices?.current?.id === part.id ? actions.choose : undefined),
  );
  const plateMissing = !parts.some(({ details }) => details.kind === "plate");
  const nozzleMissing = !parts.some(({ details }) => details.kind === "nozzle" || details.kind === "hotend");
  return html`<p class="printers-parts-muted">What is recorded on this printer now.</p>
  <ul class="printers-parts-list" role="list">
    ${rows}
    ${nozzleMissing ? row("Nozzle · Not recorded", "No nozzle or hotend recorded") : nothing}
    ${plateMissing ? row("Plate · Not recorded", actions.choose ? "Choose the plate on the bed" : "No plate recorded on the bed", actions.choose) : nothing}
  </ul>
  ${canEdit && !choices ? html`<p role="status">Review the bed and its recorded placements in Parts &amp; supplies before changing the plate here.</p>` : nothing}
  <div class="printers-parts-actions">
    <button type="button" data-action="secondary" @click=${actions.close}>Close</button>
    ${partsLink(doc, "Open in Parts & supplies")}
  </div>`;
}

function fittedRow(
  part: ListedPart,
  authors: ReadonlyMap<string, string> | undefined,
  choose: (() => void) | undefined,
) {
  const { details, place } = part;
  const label = partKinds[details.kind].label;
  const position = place.kind === "printer" ? place.position : "";
  const source = sourceLabel(part.fitted_source, authors);
  return row(`${label} · ${details.name}`, hint(part, position ? `${position} · ${source}` : source), choose);
}

export function platePicker(
  printer: FittedPrinter,
  choices: PlateChoices | undefined,
  doc: Document,
  select: ((plate: ListedPart) => void) | undefined,
  back: () => void,
  busy: boolean,
) {
  const current = choices?.current;
  return html`<p class="printers-parts-muted">${printer.name} · Pick the plate you fitted. This records it in inventory only.</p>
  ${current ? html`<p class="printers-parts-muted">The current plate, ${current.details.name}, will return to ${returnLabel(current)}.</p>` : nothing}
  ${
    choices
      ? html`<ul class="printers-parts-list" role="list">
          ${choices.stock.map((plate) => {
            const where = plate.place.kind === "shelf" ? plate.place.name : "Holding";
            return row(plate.details.name, hint(plate, where), select ? () => select(plate) : undefined);
          })}
          ${current ? row(current.details.name, hint(current, "On the bed now")) : nothing}
        </ul>
        ${!choices.stock.length ? html`<p>No other stock plates are listed for this printer.</p>` : nothing}`
      : html`<p>Review the bed and its recorded placements in Parts &amp; supplies before changing the plate here.</p>`
  }
  <div class="printers-parts-actions">
    <button type="button" data-action="secondary" ?disabled=${busy} @click=${back}>Cancel</button>
    ${busy ? nothing : partsLink(doc, "A plate that isn’t listed")}
  </div>`;
}

export function plateChanged(
  printer: string,
  plate: string,
  returned: string | undefined,
  back: () => void,
  close: () => void,
) {
  return html`<p role="status">${plate} is on ${printer}.${returned ? ` ${returned}.` : ""}</p>
  <div class="printers-parts-actions">
    <button type="button" data-action="secondary" @click=${back}>Back to fitted</button>
    <button type="button" data-action="primary" @click=${close}>View ${printer}</button>
  </div>`;
}

function row(name: string, detail: string, go?: () => void) {
  const text = html`<span class="printers-parts-item-label">
    <span class="printers-parts-name">${name}</span><span class="printers-parts-hint">${detail}</span>
  </span>`;
  return html`<li>
    ${
      go
        ? html`<button type="button" class="printers-parts-row printers-parts-fitted-row" @click=${go}>${text}
          <span class="printers-parts-arrow" aria-hidden="true">›</span></button>`
        : html`<div class="printers-parts-row printers-parts-fitted-row">${text}</div>`
    }
  </li>`;
}

function hint(part: ListedPart, place: string) {
  const usage = partUsage(part.details.kind, part.wear);
  return [
    place,
    usage.value === null ? null : `${usage.value} ${usage.label}`,
    part.details.fit.kind === "unknown" ? "Fit not recorded" : null,
    part.worn ? "Worn" : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function partsLink(doc: Document, label: string) {
  return html`<a class="link" href=${appHref("/printers/parts", doc)}>${label}</a>`;
}
