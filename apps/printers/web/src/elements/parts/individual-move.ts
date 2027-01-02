import type { BrowserRuntime, Session } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import {
  type IndividualDetail,
  type IndividualPart,
  type ListedPart,
  type MoveResult,
  moveIndividualPart,
  type Place,
  type PrinterOption,
} from "./individual-api";
import { lastShelf, placeLabel, samePlace } from "./individual-view";
import { partKinds, suggestsPosition } from "./part-kinds";
import { heading } from "./presentation";

const holding = { kind: "holding" } as const;

export interface Destination {
  readonly place: Place;
  readonly occupant?: ListedPart;
}

function choice(label: string, hint: string, choose: () => void) {
  return html`<li>
    <button type="button" class="printers-parts-row printers-parts-individual-row" @click=${choose}>
      <span class="printers-parts-item-label">
        <span class="printers-parts-name">${label}</span><span class="printers-parts-hint">${hint}</span>
      </span>
      <span class="printers-parts-arrow" aria-hidden="true">›</span>
    </button>
  </li>`;
}

interface MoveChoices {
  readonly detail: IndividualDetail;
  readonly parts: readonly ListedPart[];
  readonly printers: readonly PrinterOption[];
  readonly canFit: boolean;
  readonly choose: (destination: Destination) => void;
}

function knownPositions({ detail, parts, printers, canFit, choose }: MoveChoices) {
  if (!canFit) return [];
  return parts.flatMap((occupant) => {
    const { id, place } = occupant;
    if (!suggestsPosition(detail.part.details.kind, occupant.details.kind)) return [];
    if (place.kind !== "printer" || id === detail.part.id || !printers.some(({ id }) => id === place.printer_id)) {
      return [];
    }
    return [
      choice(placeLabel(place, printers), `Currently fitted: ${occupant.details.name}`, () =>
        choose({ place, occupant }),
      ),
    ];
  });
}

function chooseDestination(choices: MoveChoices) {
  const { detail, printers, canFit, choose } = choices;
  const current = detail.part.place;
  const shelf = lastShelf(detail);
  const isAway = (place: Place) => !samePlace(place, current);
  return html`
    <ul class="printers-parts-list" role="list">
      ${
        shelf && isAway(shelf)
          ? choice(placeLabel(shelf, printers), "Where it was kept before", () => choose({ place: shelf }))
          : nothing
      }
      ${knownPositions(choices)}
      ${isAway(holding) ? choice("Holding", "Keep it without a shelf or printer", () => choose({ place: holding })) : nothing}
      ${choice("Retire it", "Worn out or broken. Its history is kept.", () => choose({ place: { kind: "retired" } }))}
    </ul>
    ${shelfForm(current, choose)}
    ${canFit && printers.length ? printerForm(choices) : nothing}
  `;
}

function shelfForm(current: Place, choose: MoveChoices["choose"]) {
  return destinationForm(
    "Another shelf or bin",
    (data) => {
      const name = entry(data, "shelf");
      const place = { kind: "shelf", name } as const;
      if (name && !samePlace(place, current)) choose({ place });
    },
    html`<label data-field>Shelf or bin
    <input name="shelf" maxlength="160" required />
  </label>`,
  );
}

function printerForm({ detail, printers, parts, choose }: MoveChoices) {
  const {
    place: current,
    details: { kind },
  } = detail.part;
  return destinationForm(
    "Fit to a printer",
    (data) => {
      const printer_id = entry(data, "printer");
      const position = entry(data, "position");
      if (!position || !printers.some(({ id }) => id === printer_id)) return;
      const place = { kind: "printer", printer_id, position } as const;
      if (samePlace(place, current)) return;
      const occupant = parts.find((part) => samePlace(part.place, place));
      choose(occupant ? { place, occupant } : { place });
    },
    html`<label data-field>Printer
    <select name="printer" required>
      ${printers.map(({ id, name }) => html`<option value=${id}>${name}</option>`)}
    </select>
  </label>
  <label data-field>Position
    <input name="position" maxlength="160" placeholder=${`e.g. ${partKinds[kind].position}`} required />
  </label>`,
  );
}

function entry(form: FormData, name: string) {
  return String(form.get(name) ?? "").trim();
}

function destinationForm(label: string, submit: (data: FormData) => void, fields: TemplateResult) {
  return html`<details class="printers-parts-movement">
    <summary>${label}</summary>
    <form class="printers-parts-fields printers-parts-move-form" aria-label=${label} @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      if (event.currentTarget instanceof HTMLFormElement) submit(new FormData(event.currentTarget));
    }}>
      ${fields}
      <button type="submit" data-action="secondary">Continue</button>
    </form>
  </details>`;
}

export function returnLabel(occupant: ListedPart) {
  return occupant.return_shelf ?? "Holding";
}

export function movedMessage({ place, occupant }: Destination, printers: readonly PrinterOption[]) {
  const moved = place.kind === "retired" ? "Part retired." : `Moved to ${placeLabel(place, printers)}.`;
  return occupant ? `${moved} ${occupant.details.name} returned to ${returnLabel(occupant)}.` : moved;
}

export function submitMove(
  runtime: BrowserRuntime,
  { id, revision }: Pick<IndividualPart, "id" | "revision">,
  { place, occupant }: Destination,
) {
  return runtime
    .mutate(moveIndividualPart, {
      id,
      revision,
      destination: place,
      ...(occupant ? { replacement: { id: occupant.id, revision: occupant.revision } } : {}),
    })
    .catch((): MoveResult => "unconfirmed");
}

export function mayAssign(session: Session | null, printer: string) {
  const access = session?.access;
  return (
    access?.role === "admin" ||
    (access?.role === "user" && (access.printer_ids === null || access.printer_ids.includes(printer)))
  );
}

export function canMoveFrom({ part }: IndividualDetail, session: Session | null) {
  return !!session && (part.place.kind !== "printer" || mayAssign(session, part.place.printer_id));
}

interface MoveScreen {
  readonly choices: MoveChoices;
  readonly target: Destination | undefined;
  readonly printers: readonly PrinterOption[];
  readonly saving: boolean;
  readonly status: TemplateResult;
  readonly cancel: () => void;
  readonly back: () => void;
  readonly save: (destination: Destination) => void;
}

export function moveScreen({ choices, target, printers, saving, status, cancel, back, save }: MoveScreen) {
  const { part } = choices.detail;
  return html`${heading(part.details.name, { label: "Back to the part", go: cancel, disabled: saving })}
    <section class="printers-parts-card printers-parts-move" aria-labelledby="part-move-title">
      <h2 id="part-move-title" class="printers-parts-title" tabindex="-1">${target ? "Confirm move" : "Move this part"}</h2>
      ${
        target
          ? confirmMove(part.details.name, target, printers, { saving, back, save })
          : html`<p class="printers-parts-muted">Now: ${placeLabel(part.place, printers)}. Choose where it is going.</p>
            ${chooseDestination(choices)}${status}
            <div class="printers-parts-actions">
              <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
            </div>`
      }
    </section>`;
}

function confirmMove(
  name: string,
  target: Destination,
  printers: readonly PrinterOption[],
  { saving, back, save }: Pick<MoveScreen, "saving" | "back" | "save">,
) {
  const occupant = target.occupant;
  return html`
    <p>${name} → ${placeLabel(target.place, printers)}</p>
    ${target.place.kind === "retired" ? html`<p>The part's history is kept. It cannot be moved again.</p>` : nothing}
    ${occupant ? html`<p>${occupant.details.name} will return to ${returnLabel(occupant)}.</p>` : nothing}
    <div class="printers-parts-actions">
      <button type="button" data-action="secondary" ?disabled=${saving} @click=${back}>Back</button>
      <button type="button" data-action="primary" ?disabled=${saving}
        @click=${() => save(target)}>${saving ? "Saving…" : target.place.kind === "retired" ? "Retire part" : "Move part"}</button>
    </div>`;
}
