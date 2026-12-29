import { html, nothing } from "lit";
import type { Draft, Entry, Printer, PrinterId } from "./api";
import { partUseText } from "./part-use";

const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" });
const logged = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const workLimit = 200;
const partLimit = 120;
const noteLimit = 2_000;

export function performed(on: string) {
  return html`<time datetime=${on}>${date.format(new Date(on))}</time>`;
}

export function collect(form: HTMLFormElement): Draft {
  const fields = new FormData(form);
  const text = (name: string) => String(fields.get(name) ?? "").trim();
  return {
    work: text("work"),
    performed_on: text("performed_on"),
    part: text("part") || null,
    note: text("note") || null,
  };
}

interface Actions {
  readonly busy: boolean;
  readonly save: (form: HTMLFormElement) => void;
  readonly cancel: () => void;
}

export function addForm(printers: readonly Printer[], selected: PrinterId | undefined, actions: Actions) {
  const today = new Date();
  const current = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const preferred = selected ?? (printers.length === 1 ? printers[0]?.id : undefined);
  return html`<form class="printers-maintenance-card printers-maintenance-form" aria-label="Add entry" @submit=${submit(actions.save)}>
    <h2 class="printers-maintenance-title" tabindex="-1">Add entry</h2>
    <p class="printers-maintenance-muted">Record work already done on a printer.</p>
    <fieldset class="printers-maintenance-fields" ?disabled=${actions.busy}>
      <label class="text-field">Printer
        <select class="printers-maintenance-input" name="printer" required>
          <option value="" ?selected=${preferred === undefined}>Choose a printer</option>
          ${printers.map((item) => html`<option value=${item.id} ?selected=${item.id === preferred}>${item.name}</option>`)}
        </select>
      </label>
      ${fields({ work: "", performed_on: current, part: null, note: null })}
      ${saveActions("Add entry", actions.cancel)}
    </fieldset>
    <p class="printers-maintenance-hint">Works while the printer is offline. Nothing is sent to the printer.</p>
  </form>`;
}

interface EditActions extends Actions {
  readonly remove: (form: HTMLFormElement) => void;
}

export function editForm(entry: Entry, draft: Draft, printer: Printer, author: string, actions: EditActions) {
  return html`<form class="printers-maintenance-card printers-maintenance-form" aria-label="Correct entry" @submit=${submit(actions.save)}>
    <h2 class="printers-maintenance-title" tabindex="-1">${entry.work}</h2>
    <p class="printers-maintenance-muted">${printer.name} · Logged by ${author} on
      <time datetime=${entry.logged_at}>${logged.format(new Date(entry.logged_at))}</time></p>
    <fieldset class="printers-maintenance-fields" ?disabled=${actions.busy}>
      ${fields(draft)}
      ${entry.part_used ? html`<p class="printers-maintenance-muted">${partUseText(entry.part_used)}</p>` : nothing}
      ${saveActions("Save changes", actions.cancel, actions.remove)}
    </fieldset>
  </form>`;
}

export function removal(
  entry: Entry,
  printer: Printer,
  author: string,
  actions: Omit<Actions, "save">,
  remove: () => void,
) {
  return html`<section class="printers-maintenance-card printers-maintenance-form" aria-label="Remove entry">
    <h2 class="printers-maintenance-title" tabindex="-1">Remove this entry?</h2>
    <p class="printers-maintenance-muted">${entry.work} · ${printer.name} · ${performed(entry.performed_on)} · ${author}</p>
    <p class="printers-maintenance-muted">This permanently removes the entry from the printer’s maintenance history.</p>
    ${entry.part_used?.deducted ? html`<p class="printers-maintenance-muted">This returns one unit to Parts & supplies.</p>` : nothing}
    <div class="printers-maintenance-actions">
      <button type="button" data-action="primary" ?disabled=${actions.busy} @click=${remove}>Remove entry</button>
      <button type="button" data-action="secondary" ?disabled=${actions.busy} @click=${actions.cancel}>Cancel</button>
    </div>
  </section>`;
}

function fields(draft: Draft) {
  return html`
    <label class="text-field">What was done
      <input class="printers-maintenance-input" name="work" required maxlength=${workLimit} .value=${draft.work}>
    </label>
    <div class="text-field">
      <label for="maintenance-date">Date</label>
      <input class="printers-maintenance-input" id="maintenance-date" type="date" name="performed_on" required .value=${draft.performed_on}
        aria-describedby="maintenance-date-hint">
      <span class="printers-maintenance-hint" id="maintenance-date-hint">Can be in the past.</span>
    </div>
    <div class="text-field">
      <label for="maintenance-part">Part of the printer (optional)</label>
      <input class="printers-maintenance-input" id="maintenance-part" name="part" maxlength=${partLimit} .value=${draft.part ?? ""}
        aria-describedby="maintenance-part-hint">
      <span class="printers-maintenance-hint" id="maintenance-part-hint">Free text, such as “AMS 2” or “Left nozzle”.</span>
    </div>
    <label class="text-field">Note (optional)
      <textarea class="printers-maintenance-input" rows="2" name="note" maxlength=${noteLimit} .value=${draft.note ?? ""}></textarea>
    </label>`;
}

export function submit(save: Actions["save"]) {
  return (event: SubmitEvent) => {
    event.preventDefault();
    if (event.currentTarget instanceof HTMLFormElement) save(event.currentTarget);
  };
}

export function saveActions(label: string, cancel: Actions["cancel"], remove?: EditActions["remove"]) {
  return html`<div class="printers-maintenance-actions">
    <button data-action="primary">${label}</button>
    <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
    ${
      remove
        ? html`<button type="button" data-action="text" @click=${(event: Event) => {
            if (event.currentTarget instanceof HTMLButtonElement && event.currentTarget.form) {
              remove(event.currentTarget.form);
            }
          }}>Remove entry</button>`
        : nothing
    }
  </div>`;
}
