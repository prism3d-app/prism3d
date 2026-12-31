import type { Vector, ViewBody } from "@prism3d/shared/viewport";
import { html, nothing } from "lit";
import { partKey } from "../../open/part-placements";
import type { VolumeCheck } from "../../open/plate-volume";
import type { PlatePreview } from "../../open/preview";
import type { VolumeFit } from "../../open/volume-projection";
import type { ValidationVolume } from "../../physical-target/reference-volume";
import { partName } from "./part-dialogs";

/** Present only the most recent check for the visible plate. */
export class PlateVolumeFeedback {
  #check: VolumeCheck | undefined;
  fit: VolumeFit | undefined;
  outside: ReadonlySet<string> | undefined;

  sync(check: VolumeCheck | undefined, update: () => void) {
    if (this.#check === check) return;
    this.#check = check;
    this.fit = this.outside = undefined;
    void check?.result.then((fit) => {
      if (this.#check !== check || !check.current()) return;
      this.fit = fit;
      this.outside = fit && new Set(fit.outside.map(({ part }) => partKey(part)));
      update();
    });
  }

  get pendingOrOutside() {
    return Boolean(this.#check?.input && (!this.fit || this.fit.outside.length));
  }

  status() {
    return volumeStatus(this.#check?.input ?? null, this.fit);
  }
}

function fitText(fit: VolumeFit | undefined, reference: boolean) {
  if (fit?.outside.length) return "Slicing blocked · Outside build volume.";
  if (!fit) return "Checking build volume…";
  if (fit.unverified) return "Part fit could not be checked.";
  return reference ? "Parts fit the reference volume." : "Parts fit the build volume.";
}

function statusText(input: ValidationVolume, fit: VolumeFit | undefined) {
  const reference = input.kind === "reference";
  const check = fitText(fit, reference);
  return reference
    ? html`${check} <span>Reference only</span>: ${input.name}. <span>Printer fit is unknown.</span>`
    : html`${check} ${input.name}.`;
}

export function volumeStatus(input: ValidationVolume | null, fit: VolumeFit | undefined) {
  return html`<span id="slicer-build-volume-status" class="slicer-page-volume-status" role="status" tabindex="0" data-volume-status
    ?data-invalid=${Boolean(fit?.outside.length)}>${input ? statusText(input, fit) : html`<span>Printer fit is unknown.</span>`}</span>`;
}

export function volumeNotice(fit: VolumeFit | undefined) {
  if (!fit?.outside.length) return nothing;
  const names = fit.outside.slice(0, 3).map(({ part, name }) => partName({ index: part.index, ref: part, name }));
  const more = fit.outside.length - names.length;
  return html`<div class="slicer-page-volume-notice" data-volume-notice tabindex="0">
    <strong>Outside build volume</strong> · ${names.join(", ")}${more ? ` and ${more} more` : ""}
  </div>`;
}

// Mesh colors live in the 3D renderer's RGB space, not the CSS UI palette.
const outsideColor: Vector = [0.96, 0.25, 0.24];
const selectedColor: Vector = [1, 0.46, 0.39];

function warningBody(body: ViewBody): ViewBody {
  return { ...body, color: body.highlighted ? selectedColor : outsideColor, highlighted: false };
}

export function markOutside(
  bodies: readonly ViewBody[],
  occurrences: Extract<PlatePreview, { status: "ready" }>["occurrences"],
  outside: ReadonlySet<string> | undefined,
) {
  if (!outside?.size) return bodies;
  const marked = bodies.slice();
  for (const { part, start, end } of occurrences) {
    if (!outside.has(partKey(part))) continue;
    bodies.slice(start, end).forEach((body, offset) => {
      marked[start + offset] = warningBody(body);
    });
  }
  return marked;
}
