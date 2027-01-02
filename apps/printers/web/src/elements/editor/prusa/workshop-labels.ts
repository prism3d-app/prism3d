import { html } from "lit";
import { locationMaxLength } from "../local-api";
import { checked, field } from "../view";

export interface Labels {
  name: string;
  location: string;
}

type EditLabels = (change: (current: Labels | null) => Labels | null) => void;

export function workshopLabels(id: string, { name, location }: Labels, custom: Labels | null, edit: EditLabels) {
  return html`<label class="printers-editor-check-label">
    <input type="checkbox" class="printers-editor-check" .checked=${custom !== null}
      @change=${(event: Event) => {
        const different = checked(event);
        edit(() => (different ? { name, location } : null));
      }}>
    Use a different name or location for the workshop
  </label>
  ${custom ? sharedFields(id, custom, edit) : preview(name.trim(), location.trim())}`;
}

function preview(name: string, location: string) {
  if (!name) return html`<p class="printers-editor-hint">Enter a printer name above for the workshop.</p>`;
  const summary = location ? `${name} · ${location}` : name;
  return html`<p class="printers-editor-hint">The workshop sees this printer as
    <output aria-label="Workshop name and location">${summary}</output>, the same name and location as above.</p>`;
}

function sharedFields(id: string, labels: Labels, edit: EditLabels) {
  return html`${field(id, {
    label: "Shared name",
    name: "shared-name",
    value: labels.name,
    required: true,
    maxlength: 256,
    input: ({ value }) => edit((current) => current && { ...current, name: value }),
  })}
  ${field(id, {
    label: "Shared location (optional)",
    name: "shared-location",
    value: labels.location,
    maxlength: locationMaxLength,
    input: ({ value }) => edit((current) => current && { ...current, location: value }),
  })}`;
}
