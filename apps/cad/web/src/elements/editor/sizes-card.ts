import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { Design, Parameter } from "../../design/design";
import { MAX_PARAMETER_NAME_LENGTH } from "../../design/formula/parameters";
import { MAX_FORMULA_LENGTH } from "../../design/formula/tokens";
import type { SizeIssue } from "./size-messages";
import "./sizes.css";

export type SizeFields = Omit<Parameter, "id">;
export type SizeDraft = {
  readonly fields: SizeFields;
  readonly original?: Parameter;
  readonly revision: number;
  readonly issue?: SizeIssue | undefined;
  readonly invalid?: "name" | "note" | "value" | undefined;
};

export interface SizeDestination {
  readonly label: string;
  readonly open?: () => void;
}

const kinds = { length: "Length", angle: "Angle", number: "Number" } as const;

export function sameSizeFields(a: SizeFields, b: SizeFields) {
  return a.name === b.name && a.note === b.note && a.kind === b.kind && a.value === b.value;
}

function sizeError({ message, reason, at }: NonNullable<SizeDraft["issue"]>) {
  return html`<p class="cad-editor-inspection-error" id="cad-size-error" role="alert"
    data-error=${reason} data-field=${at ?? nothing}>${message}</p>`;
}

export function sizeCard(title: string, contents: TemplateResult) {
  return html`<section class="cad-editor-sizes-card" aria-labelledby="cad-size-title">
    <h2 class="cad-editor-inspection-title" id="cad-size-title" tabindex="-1">${title}</h2>
    ${contents}
  </section>`;
}

export function sizeList(
  parameters: Design["parameters"],
  add: (() => void) | undefined,
  edit: ((parameter: Parameter) => void) | undefined,
  close: () => void,
  notice?: string,
  review?: SizeDestination,
) {
  return sizeCard(
    "Sizes",
    html`<p>Name a dimension once, then use its name in any size field.</p>
      ${
        parameters.length
          ? html`<ul class="cad-editor-size-list">
          ${repeat(
            parameters,
            ({ id }) => id,
            (parameter) => sizeRow(parameter, edit),
          )}
        </ul>`
          : html`<p class="cad-editor-inspection-note">No sizes yet.</p>`
      }
      <p role="status" class="cad-editor-inspection-note" ?hidden=${!notice}>${notice}</p>
      <div class="cad-editor-sizes-actions">
        ${add ? html`<button type="button" data-action="primary" @click=${add}>Add size</button>` : nothing}
        ${
          review?.open
            ? html`<button type="button" data-action="secondary" @click=${review.open}>Review ${review.label.toLowerCase()}</button>`
            : nothing
        }
        <button type="button" data-action="secondary" @click=${close}>Close</button>
      </div>`,
  );
}

function sizeRow(parameter: Parameter, edit: ((parameter: Parameter) => void) | undefined) {
  const { id, name, value, note } = parameter;
  const display = `cad-size-display-${id}`;
  const description = `cad-size-note-${id}`;
  const contents = html`<span id=${display}>${name} · ${value}</span>
    ${note ? html`<small class="cad-editor-inspection-note" id=${description}>${note}</small>` : nothing}`;
  return html`<li>
    ${
      edit
        ? html`<button type="button" class="cad-editor-size-choice" data-action="secondary"
          aria-label=${name} aria-describedby=${note ? `${display} ${description}` : display} @click=${() => edit(parameter)}>
          ${contents}
        </button>`
        : html`<div class="cad-editor-size-row">${contents}</div>`
    }
  </li>`;
}

interface EditActions {
  readonly change: (name: keyof SizeFields, value: string) => void;
  readonly save: () => void;
  readonly cancel: () => void;
  readonly move: (direction: -1 | 1) => void;
  readonly remove: () => void;
}

export function sizeForm(
  draft: SizeDraft,
  { units, parameters }: Design,
  { change, save, cancel, move, remove }: EditActions,
  blocked: boolean,
  pending: boolean,
) {
  const { fields, original, issue } = draft;
  const position = parameters.findIndex(({ id }) => id === original?.id);
  const dirty = original && !sameSizeFields(fields, original);
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    save();
  };
  const input =
    (name: keyof SizeFields) =>
    ({ currentTarget }: Event) => {
      if (currentTarget instanceof HTMLInputElement || currentTarget instanceof HTMLSelectElement)
        change(name, currentTarget.value);
    };
  return sizeCard(
    original ? "Edit size" : "Add size",
    html`<form class="cad-editor-sizes-form" aria-labelledby="cad-size-title" @submit=${submit} aria-busy=${pending}>
      ${sizeField("name", draft, input("name"), pending)}
      ${sizeField("note", draft, input("note"), pending)}
      <div class="cad-editor-inspection-field">
        <label for="cad-size-kind">Kind</label>
        <select id="cad-size-kind" class="cad-editor-inspection-input" ?disabled=${pending} @change=${input("kind")}>
          ${Object.entries(kinds).map(([value, label]) => html`<option value=${value} ?selected=${value === fields.kind}>${label}</option>`)}
        </select>
      </div>
      ${sizeField("value", draft, input("value"), pending)}
      <p class="cad-editor-inspection-note">
        Use a name without spaces. For lengths, type mm or in, or leave the unit off a number to use ${units}.
      </p>
      ${issue ? sizeError(issue) : nothing}
      <div class="cad-editor-sizes-actions">
        <button type="submit" data-action="primary" ?disabled=${blocked}>${original ? "Apply changes" : "Add size"}</button>
        <button type="button" data-action="secondary" ?disabled=${pending} @click=${cancel}>Cancel</button>
      </div>
      ${position >= 0 ? listActions(position, parameters.length, blocked || !!dirty, move, remove) : nothing}
    </form>`,
  );
}

const textFields = {
  name: { label: "Name", max: MAX_PARAMETER_NAME_LENGTH },
  note: { label: "Description (optional)", max: nothing },
  value: { label: "Value or formula", max: MAX_FORMULA_LENGTH },
};

function sizeField(key: keyof typeof textFields, draft: SizeDraft, input: (event: Event) => void, pending: boolean) {
  const { label, max } = textFields[key];
  const invalid = draft.invalid === key;
  return html`<label class="cad-editor-inspection-field">${label}
    <input id=${`cad-size-${key}`} class="cad-editor-inspection-input" autocomplete="off"
      aria-invalid=${invalid} aria-describedby=${invalid ? "cad-size-error" : nothing}
      maxlength=${max} .value=${draft.fields[key]} ?disabled=${pending} @input=${input}>
  </label>`;
}

function listActions(
  position: number,
  count: number,
  disabled: boolean,
  move: EditActions["move"],
  remove: EditActions["remove"],
) {
  return html`<div class="cad-editor-sizes-actions">
    <button type="button" data-action="secondary" ?disabled=${disabled || position === 0}
      @click=${() => move(-1)}>Move up</button>
    <button type="button" data-action="secondary" ?disabled=${disabled || position === count - 1}
      @click=${() => move(1)}>Move down</button>
    <button type="button" data-action="secondary" ?disabled=${disabled} @click=${remove}>Delete size</button>
  </div>`;
}

export interface SizeUseRow {
  readonly title: string;
  readonly text: string;
  readonly label?: string;
  readonly open?: () => void;
}

export function stepSizeUse(owner: string, text: string, { label, open }: SizeDestination): SizeUseRow {
  return { title: `${owner} · ${label}`, text, ...(open && { label: `Open ${label.toLowerCase()}`, open }) };
}

export function usedSize(name: string, rows: readonly SizeUseRow[], back: () => void) {
  const single = rows.length === 1 ? rows[0] : undefined;
  return sizeCard(
    `Can’t delete ${name}`,
    html`
      <div class="cad-editor-size-refusal" role="alert">
        <strong class="cad-editor-size-refusal-title">This size is in use</strong>
        <p>Replace the size in each listed formula before deleting it.</p>
      </div>
      <ul class="cad-editor-size-list">
        ${rows.map(
          (row, index) => html`<li class="cad-editor-size-row">
            <strong id=${`cad-size-usage-${index}`}>${row.title}</strong>
            <code class="cad-editor-inspection-note">${row.text}</code>
            ${single ? nothing : openUse(row, `cad-size-usage-${index}`)}
          </li>`,
        )}
      </ul>
      <div class="cad-editor-sizes-actions">
        ${single ? openUse(single, "cad-size-usage-0", "primary") : nothing}
        <button type="button" data-action="secondary" @click=${back}>Back to Sizes</button>
      </div>`,
  );
}

function openUse({ label, open }: SizeUseRow, description: string, action = "secondary") {
  return open
    ? html`<button type="button" data-action=${action} aria-describedby=${description} @click=${open}>${label}</button>`
    : nothing;
}
