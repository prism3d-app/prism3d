import type { SavedRevision } from "@prism3d/shared/library";
import { html, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import type { ConfirmedSave, SavedSlice, SliceSaveTarget } from "../../server/save";
import { serverName } from "../../server/wire";
import { saveTitle } from "./device-save-choice";
import { plateLabel } from "./server-slice";

export const libraryTitle = "Save sliced file";
export type SaveSource = SavedRevision | File;
export type DisplayPlate = (target: SliceSaveTarget) => number;

const errors = new Map([
  ["not_found", "The slice or its project is no longer available. If the slice expired, slice again."],
  ["forbidden", "You no longer have permission to save this result."],
  ["sign_in", "Sign in again to save this result."],
  ["limit", "The source file or sliced result is too large for Library."],
  ["no_space", "Library doesn’t have enough space for this save."],
  ["lost_reply", "The save couldn’t be confirmed. Try again to check the same save."],
  ["stale_attempt", "The project or earlier result changed. Check Library before trying again."],
]);

export function saveSubject(source: SaveSource, project?: string) {
  if (!(source instanceof File)) return `${source.projectTitle} / ${source.fileName} / Revision ${source.revision}`;
  const place = project ? ` → ${project}` : "";
  return `${source.name} / This device${place}`;
}

export function saveScope(options: {
  readonly source: SaveSource;
  readonly selected: SliceSaveTarget;
  readonly available: readonly SliceSaveTarget[];
  readonly display: DisplayPlate;
  readonly choose: (targets: readonly SliceSaveTarget[]) => void;
  readonly dismiss: () => void;
}) {
  const { source, selected, available, choose, dismiss, display } = options;
  return html`
    <h2 class="slicer-page-save-title">${source instanceof File ? saveTitle : libraryTitle}</h2>
    <p class="slicer-page-caption">${saveSubject(source)}</p>
    <p>Choose which sliced files to save. Earlier revisions stay unchanged.</p>
    <ul class="slicer-page-save-destinations">
      <li><button type="button" class="slicer-page-save-row" autofocus @click=${() => choose([selected])}>
        Save ${plateLabel(display(selected))} <span aria-hidden="true">›</span>
      </button></li>
      <li><button type="button" class="slicer-page-save-row" @click=${() => choose(available)}>
        Save all sliced plates <span aria-hidden="true">›</span>
      </button></li>
    </ul>
    <div class="slicer-page-save-actions">
      <button type="button" data-action="secondary" @click=${dismiss}>Cancel</button>
    </div>`;
}

function plateSummary({ version, server, profile }: SliceSaveTarget, number: number) {
  const { model, nozzle_microns } = profile.target;
  const { process, filaments } = profile.settings.profiles;
  return html`
    <p class="slicer-page-save-summary">${plateLabel(number)} · ${serverName[server]} ${version.split("+", 1)[0]} · Server</p>
    <p class="slicer-page-caption">${model} · ${nozzle_microns / 1_000} mm<br>${process} · ${filaments.join(", ")}</p>`;
}

export function saveSummary(
  source: SaveSource,
  targets: readonly SliceSaveTarget[],
  display: DisplayPlate,
  project?: string,
) {
  return html`
    <h2 class="slicer-page-save-title">${source instanceof File ? saveTitle : libraryTitle}</h2>
    <p class="slicer-page-caption">${saveSubject(source, project)}</p>
    ${targets.map((target) => plateSummary(target, display(target)))}
    <p class="slicer-page-caption">The source and earlier slices stay unchanged.</p>`;
}

function openRevision(page: Document, project: string, revision: string, label: string) {
  const path = `/workspace/library/projects/${encodeURIComponent(project)}#revision-${encodeURIComponent(revision)}`;
  return html`<a class="link-chip" href=${appHref(path, page)}>${label}</a>`;
}

export function saveFinished(
  page: Document,
  { project, revisions }: SavedSlice,
  targets: readonly SliceSaveTarget[],
  display: DisplayPlate,
  device: boolean,
  dismiss: () => void,
) {
  const [first, ...others] = revisions;
  const noun = others.length > 0 ? "Sliced files" : "Sliced file";
  return html`
    <h2 class="slicer-page-save-title">${noun} saved</h2>
    <p role="status">${device ? "The source file and sliced output are in Library." : "The new sliced output is in Library."}</p>
    ${
      others.length > 0
        ? html`<ul class="slicer-page-save-destinations">${revisions.map(
            (revision, i) =>
              html`<li>${openRevision(page, project, revision, `Open ${plateLabel(targets[i] ? display(targets[i]) : i + 1)} in Library`)}</li>`,
          )}</ul>`
        : nothing
    }
    <div class="slicer-page-save-actions">
      ${first && others.length === 0 ? openRevision(page, project, first, "Open in Library") : nothing}
      <button type="button" data-action="secondary" autofocus @click=${dismiss}>Done</button>
    </div>`;
}

export function saveOutcome(save: ConfirmedSave, device: boolean, dismiss: () => void, chooseAgain: () => void) {
  const progress = save.progress;
  if (progress.status === "saving") {
    const message = device ? "Saving source file and sliced output…" : "Saving sliced output…";
    return html`<p role="status">${message}</p>
      <div class="slicer-page-save-actions">
        <button type="button" data-action="primary" disabled>Saving…</button>
        <button type="button" data-action="secondary" disabled>Cancel</button>
      </div>`;
  }
  if (progress.status !== "failed") return nothing;
  return html`
    <p role="alert" data-error=${progress.code}>${errors.get(progress.code) ?? "The sliced file couldn’t be saved."}</p>
    <div class="slicer-page-save-actions">
      ${
        device && save.canChangeDestination
          ? html`<button type="button" data-action="secondary" @click=${chooseAgain}>Choose another project</button>`
          : nothing
      }
      <button type="button" data-action="primary" autofocus @click=${() => void save.confirm()}>Try again</button>
      <button type="button" data-action="secondary" @click=${dismiss}>Cancel</button>
    </div>`;
}
