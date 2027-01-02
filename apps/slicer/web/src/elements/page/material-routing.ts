import { html, nothing } from "lit";
import type { MaterialEditor } from "../../settings/material-editor";
import { type Filament, filamentLabel, routeProblem, swatch } from "./material-filament";

type Role = "body" | "contact";
type Review = (index: number, trigger: "tool" | "review") => void;
const roles = { body: "Support body", contact: "Support interface" };

function selection(event: Event) {
  const field = event.currentTarget;
  if (!(field instanceof HTMLSelectElement) || field.value === "") return null;
  return Number(field.value);
}

function toolChoices(slot: Filament, tool: number | null) {
  return html`
    <option value="">Unassigned</option>
    ${
      tool !== null && !slot.tools.includes(tool)
        ? html`<option value=${tool} disabled>Tool ${tool + 1} · Unavailable</option>`
        : nothing
    }
    ${slot.tools.map((value) => html`<option value=${value}>Tool ${value + 1}</option>`)}`;
}

function feed(routes: MaterialEditor["routes"], index: number, tool: number) {
  const kind = routes.some((value, other) => other !== index && value === tool) ? "Shared" : "Dedicated";
  return html`<span class="slicer-page-caption" role="status"
    aria-label=${`${kind} feed for filament ${index + 1}`}>Feed · ${kind}</span>`;
}

/** Keep pinned slot positions intact throughout review, including when clearing a route. */
export class MaterialRouting {
  readonly routes: (number | null)[];
  supports: MaterialEditor["supports"];

  constructor(private readonly editor: MaterialEditor) {
    this.routes = [...editor.routes];
    this.supports = editor.supports;
  }

  #tool(slot: Filament, index: number, refresh: () => void, review: Review) {
    const tool = this.routes[index] ?? null;
    const problem = routeProblem(slot, tool);
    const change = (event: Event) => {
      const value = selection(event);
      if (value === null) return review(index, "tool");
      this.routes[index] = value;
      refresh();
    };
    return html`
      <div>
        <label class="text-field slicer-page-material-row">
          <span>${swatch(slot)}<bdi>${filamentLabel(slot, index)}</bdi></span>
          <select class="slicer-page-material-select" data-tool=${index} data-route=${tool ?? ""} aria-label=${`Tool for filament ${filamentLabel(slot, index)}`}
            aria-invalid=${problem ? "true" : "false"} ?disabled=${!slot.tools.length && tool === null}
            @change=${change}>${toolChoices(slot, tool)}</select>
        </label>
        ${
          problem || tool === null
            ? html`<span class="slicer-page-material-note" role="status">${problem}</span>`
            : feed(this.routes, index, tool)
        }
      </div>`;
  }

  #support(role: Role, refresh: () => void) {
    if (!this.supports) return nothing;
    const selected = this.supports[role];
    const missing = selected !== null && !this.editor.slots[selected];
    const change = (event: Event) => {
      if (this.supports) this.supports = { ...this.supports, [role]: selection(event) };
      refresh();
    };
    return html`
      <label class="text-field slicer-page-material-row">${roles[role]}
        <select class="slicer-page-material-select" data-route=${selected ?? ""} aria-label=${roles[role]} aria-invalid=${missing ? "true" : "false"} @change=${change}>
          <option value="">Automatic</option>
          ${missing ? html`<option disabled value=${selected}>${selected + 1} · Unavailable</option>` : nothing}
          ${this.editor.slots.map((slot, index) => html`<option value=${index}>${filamentLabel(slot, index)}</option>`)}
        </select>
      </label>`;
  }

  view(refresh: () => void, review: Review) {
    const { slots } = this.editor;
    return html`
      <p>Numbers identify project filaments, not colors or feeder slots. Filaments on the same tool share a nozzle.
        No loaded spool is required.</p>
      ${slots.map((slot, index) => this.#tool(slot, index, refresh, review))}
      ${this.#support("body", refresh)}
      ${this.#support("contact", refresh)}
      ${
        this.supports
          ? html`<p>The interface touches the supported surface. Both choices stay set while supports are off.</p>`
          : nothing
      }
      ${slots.map(
        (slot, index) => html`
          <button type="button" class="slicer-page-material-review" data-review=${index} @click=${() => review(index, "review")}>
            <span>Review uses of filament <bdi>${filamentLabel(slot, index)}</bdi></span>
            <span class="slicer-page-caption">Check assignments before removing a route</span>
          </button>`,
      )}`;
  }

  review(index: number, keep: () => void, unassign: () => void) {
    const slot = this.editor.slots[index];
    if (!slot) return nothing;
    const uses = [...slot.usedBy];
    if (this.supports?.body === index) uses.push(roles.body);
    if (this.supports?.contact === index) uses.push(roles.contact);
    return html`
      <p>Unassigning the tool keeps filament <bdi>${filamentLabel(slot, index)}</bdi> and its assignments.
        Choose a compatible tool before slicing any of these uses.</p>
      ${
        uses.length
          ? html`<ul class="slicer-page-material-uses" aria-label=${`Uses of filament ${index + 1}`}>
              ${uses.map((use) => html`<li><bdi>${use}</bdi></li>`)}
            </ul>`
          : html`<p>No uses on this plate.</p>`
      }
      <p>Painted faces keep their own filament.</p>
      <div class="slicer-page-plate-dialog-actions slicer-page-material-actions">
        <button type="button" data-action="secondary" autofocus @click=${keep}>Keep filament</button>
        ${
          this.routes[index] == null
            ? nothing
            : html`<button type="button" data-action="primary" @click=${unassign}>Unassign tool</button>`
        }
      </div>`;
  }
}
