import { html, nothing } from "lit";
import type { Change, Printer, Task } from "./api";
import type { Recommendation } from "./wire";

interface CardActions {
  readonly admin: boolean;
  readonly busy: boolean;
  readonly write: (change: Change) => Promise<void>;
  readonly editHours: () => void;
}

export function recommendationsCard(printer: Printer, tasks: readonly Task[], actions: CardActions) {
  const settings = printer.recommendations;
  if (!settings) return nothing;
  const source = sharedSource(printer, tasks);
  return html`<section class="printers-maintenance-card" aria-label="Recommended tasks"
    data-maintenance-recommendations=${settings.enabled ? "on" : "off"}>
    <h2 class="printers-maintenance-title">Recommended tasks</h2>
    <p class="printers-maintenance-muted">
      ${
        settings.enabled
          ? "Recommended tasks are on. When the manufacturer gives a range, Prism3D uses the midpoint by default."
          : "Recommended tasks are paused. Individual settings and custom tasks are unchanged."
      }
    </p>
    ${source ? sourceLink(source) : nothing}
    ${actions.admin ? manage(printer.id, settings.enabled, actions) : nothing}
    ${settings.needs_hours ? hoursPrompt(actions) : nothing}
  </section>`;
}

function manage(printer: Printer["id"], enabled: boolean, { busy, write }: CardActions) {
  return html`<details>
    <summary class="printers-maintenance-manage" data-recommendations-manage>Manage</summary>
    <div class="printers-maintenance-manage-content printers-maintenance-caption">
      <div class="printers-maintenance-actions">
        <span id="maintenance-recommendations-toggle">Recommended tasks</span>
        <button type="button" class="switch" role="switch" aria-labelledby="maintenance-recommendations-toggle"
          aria-checked=${enabled} ?disabled=${busy}
          @click=${() => void write({ kind: "set-recommendations", printer, enabled: !enabled })}></button>
      </div>
      <p class="printers-maintenance-hint">Use Edit or Change interval on a task to manage its individual reminder.</p>
    </div>
  </details>`;
}

function hoursPrompt({ admin, busy, editHours }: CardActions) {
  return html`<div class="printers-maintenance-caption" data-recommendations-needs-hours>
    <p class="printers-maintenance-hint">Starting print hours are unknown. You can use Maintenance now;
      enter hours to help track print-hour recommendations.</p>
    ${
      admin
        ? html`<button type="button" class="printers-maintenance-enter-hours" data-action="secondary"
          data-recommendations-hours-edit ?disabled=${busy} @click=${editHours}>Enter hours</button>`
        : nothing
    }
  </div>`;
}

// The task links remain authoritative when a printer has more than one source page.
function sharedSource(printer: Printer, tasks: readonly Task[]): Recommendation | undefined {
  const sources = new Map(
    tasks.flatMap(({ printer_id, recommendation }) =>
      printer_id === printer.id && recommendation ? [[recommendation.source_url, recommendation]] : [],
    ),
  );
  return sources.size === 1 ? sources.values().next().value : undefined;
}

export function hasRange(recommendation: Recommendation) {
  return recommendation.min !== recommendation.max;
}

export function sourceLink({ maker, source_url }: Recommendation) {
  return html`<a class="external-link" data-recommendation-source href=${source_url} target="_blank" rel="noreferrer">
    ${maker}’s page<span aria-hidden="true"> ↗</span></a>`;
}

function printUnit(unit: Recommendation["unit"], count: number) {
  const label = count === 1 ? unit.slice(0, -1) : unit;
  return unit === "hours" ? `print ${label}` : label;
}

export function recommendationSummary(recommendation: Recommendation) {
  const { maker, min, max, unit, uses_default } = recommendation;
  const range = hasRange(recommendation);
  const midpoint = (min + max) / 2;
  return html`<p class="printers-maintenance-hint" data-recommendation-summary>
    ${maker} recommends <data value=${min}>${min}</data>${
      range ? html`–<data value=${max}>${max}</data>` : nothing
    } ${printUnit(unit, max)}.
    ${
      range
        ? html`Prism3D’s default is the midpoint (<data data-recommendation-midpoint value=${midpoint}>${midpoint}</data> ${printUnit(unit, midpoint)}).`
        : uses_default
          ? "Using Prism3D’s default."
          : nothing
    }
    ${uses_default ? nothing : "This task uses a changed interval."}
  </p>`;
}

export function intervalChoice(recommendation: Recommendation | null) {
  return recommendation === null ? nothing : recommendation.uses_default ? "default" : "changed";
}
