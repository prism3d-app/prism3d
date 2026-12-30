import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import type { ExportFormat } from "../../export/preference";
import type { ExportBody, ExportDetail, Exported, ExportUnit } from "../../export/write";
import type { OpenDesign } from "../../open/open-design";
import type { ExportSource } from "./export-source";

/** What the person has chosen. */
export interface ExportChoices {
  readonly format: ExportFormat;
  /** The IDs of the bodies to write. */
  readonly bodies: ReadonlySet<string>;
  readonly unit: ExportUnit;
  readonly detail: ExportDetail;
}

/** The dialog while it is open. The source is missing until it is built, and `failed` when it cannot be. */
export interface ExportView extends ExportChoices {
  readonly source: ExportSource | "opening" | "failed";
  /** The file for these choices. Undefined while it is made, and `failed` when it could not be. */
  readonly made?: Exported | "failed" | undefined;
}

interface Actions {
  readonly choose: (change: Partial<ExportChoices>) => void;
  readonly download: () => void;
  readonly cancel: () => void;
  /** What saves the file to the design's project, once Projects has given it. */
  readonly save: Saving | undefined;
}

interface Saving {
  /** Says how the save went. */
  readonly form: HTMLElement;
  readonly isSaving: boolean;
  readonly start: () => void;
}

const formats: readonly (readonly [ExportFormat, string])[] = [
  ["3mf", "3MF"],
  ["stl", "STL"],
  ["step", "STEP"],
];
const units: readonly (readonly [ExportUnit, string])[] = [
  ["mm", "Millimeters (mm)"],
  ["in", "Inches (in)"],
];
const details: readonly (readonly [ExportDetail, string])[] = [
  ["coarse", "Coarse"],
  ["standard", "Standard"],
  ["fine", "Fine"],
];

/** Where the file comes from, under the title. */
function about(design: OpenDesign, { source }: ExportView) {
  const { saved, name } = design;
  if (!saved) return `${name}.cad · Only in this browser`;
  const isLast = source === "opening" || source === "failed" || source.revision !== undefined;
  const place = isLast ? "Last saved result" : saved.projectTitle;
  return `${saved.fileName} · ${place} · Revision ${saved.revision}`;
}

function bodyChoices(all: readonly ExportBody[], chosen: ReadonlySet<string>, choose: Actions["choose"]) {
  const set = (ids: readonly string[]) => choose({ bodies: new Set(ids) });
  const toggle = (id: string) =>
    set(all.flatMap((body) => (chosen.has(body.id) !== (body.id === id) ? [body.id] : [])));
  const every = all.every(({ id }) => chosen.has(id));
  return html`
    <fieldset class="cad-editor-export-group">
      <legend class="cad-editor-export-label cad-editor-export-legend">Bodies</legend>
      <div class="cad-editor-export-row">
        <label class="checkbox"><input type="checkbox" .checked=${live(every)}
          @change=${() => set(every ? [] : all.map(({ id }) => id))} />All bodies</label>
        ${all.map(
          ({ id, name }) => html`<label class="checkbox"><input type="checkbox" .checked=${live(chosen.has(id))}
            @change=${() => toggle(id)} />${name}</label>`,
        )}
      </div>
    </fieldset>`;
}

function list<T extends string>(
  id: string,
  label: string,
  options: readonly (readonly [T, string])[],
  value: T,
  choose: (value: T) => void,
) {
  const pick = (event: Event) => {
    const chosen = options[(event.currentTarget as HTMLSelectElement).selectedIndex];
    if (chosen) choose(chosen[0]);
  };
  return html`<div class="text-field">
    <label for=${id}>${label}</label>
    <select id=${id} @change=${pick}>
      ${options.map(([option, name]) => html`<option .selected=${live(option === value)}>${name}</option>`)}
    </select>
  </div>`;
}

/** What is wrong with the file, or with where it would come from. */
function notice(design: OpenDesign, { source, made }: ExportView) {
  const note = (text: string) => html`<p class="cad-editor-export-note" role="status">${text}</p>`;
  if (source === "opening") return note(`Opening revision ${design.saved?.revision}…`);
  if (source === "failed") return note(`Revision ${design.saved?.revision} could not be opened. Try again later.`);
  if (made === "failed") return note("The file could not be made. Close this and try again.");
  const open = made ? source.bodies.filter(({ id }) => made.open.includes(id)).map(({ name }) => name) : [];
  if (open.length) {
    const what =
      open.length === 1 ? `The ${open[0]} mesh isn’t` : `These meshes aren’t watertight: ${open.join(", ")}.`;
    return html`<div class="cad-editor-export-warning" role="status">
      <p class="cad-editor-export-problem">${open.length === 1 ? `${what} watertight.` : what}</p>
      <p>The exported file may have gaps in its surface.</p>
    </div>`;
  }
  return design.saved ? nothing : note("Save the design to a project before exporting to Library.");
}

/** The choices and what they lead to. The dialog around it belongs to the editor. */
export function exportDialog(design: OpenDesign, view: ExportView, actions: Actions) {
  const { choose, download, cancel, save } = actions;
  const { source, format, bodies, unit, detail, made } = view;
  const ready = typeof source === "object";
  const isMesh = ready && source.isMesh;
  return html`
    <div class="cad-editor-export-group">
      <h2 id="cad-editor-export-title" class="cad-editor-export-title">Export design</h2>
      <p class="cad-editor-export-about">${about(design, view)}</p>
    </div>
    <div class="cad-editor-export-group" role="group" aria-labelledby="cad-editor-export-format">
      <p id="cad-editor-export-format" class="cad-editor-export-label">Format</p>
      <div class="cad-editor-export-row">
        ${formats.map(
          ([
            value,
            name,
          ]) => html`<button type="button" class="chip cad-editor-export-format" aria-pressed=${value === format}
            ?disabled=${value === "step" && isMesh} @click=${() => choose({ format: value })}>${name}</button>`,
        )}
      </div>
      ${
        isMesh
          ? html`<p class="cad-editor-export-unavailable">
              STEP is unavailable because this design was cut from a downloaded mesh.
            </p>`
          : nothing
      }
    </div>
    ${ready ? bodyChoices(source.bodies, bodies, choose) : nothing}
    ${
      format === "step"
        ? nothing
        : html`<div class="cad-editor-export-options">
            ${list("cad-editor-export-unit", "Units", units, unit, (value) => choose({ unit: value }))}
            ${list("cad-editor-export-detail", "Mesh detail", details, detail, (value) => choose({ detail: value }))}
          </div>`
    }
    ${notice(design, view)}${save?.form ?? nothing}
    <div class="cad-editor-export-actions">
      <button type="button" data-action="primary" ?disabled=${typeof made !== "object"} @click=${download}>
        Download
      </button>
      ${
        save
          ? html`<button type="button" data-action="secondary"
              ?disabled=${typeof made !== "object" || save.isSaving} @click=${save.start}>Save to project</button>`
          : nothing
      }
      <button type="button" data-action="secondary" @click=${cancel}>Cancel</button>
    </div>`;
}
