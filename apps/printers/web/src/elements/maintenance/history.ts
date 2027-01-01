import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Entry, Printer } from "./api";
import { performed } from "./editor";
import { partUseText } from "./part-use";

interface Links {
  readonly href: (printer: Printer) => string;
  readonly author: (entry: Entry) => string;
  readonly add: () => void;
  readonly correct: (entry: Entry) => void;
  readonly busy: boolean;
}

export function logHeading(
  title: string,
  nested: boolean,
  description: string | undefined,
  back: TemplateResult | typeof nothing,
) {
  return html`<header class="printers-maintenance-heading">
    <div class="printers-maintenance-caption">
      <p class="printers-maintenance-eyebrow">Printers${nested ? " / Maintenance" : ""}</p>
      <h1 tabindex="-1">${title}</h1>
      ${description ? html`<p class="printers-maintenance-muted">${description}</p>` : nothing}
    </div>
    ${back}
  </header>`;
}

export function history(
  entries: readonly Entry[],
  printers: readonly Printer[],
  selected: Printer | undefined,
  links: Links,
) {
  const names = new Map(printers.map((printer) => [printer.id, printer]));
  return html`<section class=${selected ? "printers-maintenance-card printers-maintenance-history" : "printers-maintenance-card"}
    aria-label=${selected ? "Printer history" : "Recent work"}>
    <header class="printers-maintenance-heading">
      <h2 class="printers-maintenance-title" tabindex="-1">${selected ? "History" : "Recently done"}</h2>
      ${selected ? html`<button type="button" data-action="secondary" ?disabled=${links.busy} @click=${links.add}>Add entry</button>` : nothing}
    </header>
    ${
      entries.length
        ? html`<ul class="printers-maintenance-entries">
          ${repeat(
            entries,
            (entry) => entry.id,
            (entry) => row(entry, selected ? undefined : names.get(entry.printer_id), links),
          )}
        </ul>`
        : emptyHistory(printers.length)
    }
  </section>`;
}

function emptyHistory(printers: number) {
  return printers
    ? html`<p role="status" data-result="empty-log">No maintenance entries yet.</p>`
    : html`<p role="status" data-result="empty-fleet">No printers are available to log maintenance.</p>`;
}

function row(entry: Entry, printer: Printer | undefined, links: Links) {
  return html`<li>
    <article aria-label=${entry.work} class="printers-maintenance-entry">
      <div class="printers-maintenance-caption">
        <h3 class="printers-maintenance-work">${entry.work}${entry.part ? ` · ${entry.part}` : ""}</h3>
        <p class="printers-maintenance-muted">${performed(entry.performed_on)} · <span>${links.author(entry)}</span></p>
        ${entry.part_used ? html`<p class="printers-maintenance-muted">${partUseText(entry.part_used)}</p>` : nothing}
        ${entry.note ? html`<p class="printers-maintenance-note">${entry.note}</p>` : nothing}
        ${printer ? html`<a class="link link-row" href=${links.href(printer)}>${printer.name}</a>` : nothing}
      </div>
      ${
        entry.can_correct
          ? html`<div class="printers-maintenance-actions">
              <button type="button" data-action="secondary" class="printers-maintenance-row-action"
                ?disabled=${links.busy} @click=${() => links.correct(entry)}>Correct</button>
            </div>`
          : nothing
      }
    </article>
  </li>`;
}

export function printerLinks(printers: readonly Printer[], href: Links["href"]) {
  return printers.length
    ? html`<nav class="printers-maintenance-card" aria-label="History by printer">
        <h2 class="printers-maintenance-title">By printer</h2>
        <div class="printers-maintenance-actions">
          ${printers.map((printer) => html`<a class="link" href=${href(printer)}>${printer.name}</a>`)}
        </div>
      </nav>`
    : nothing;
}
