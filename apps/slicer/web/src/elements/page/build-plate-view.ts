import { fitsScene, type ViewBody } from "@prism3d/shared/viewport";
import { html, nothing } from "lit";
import { unionBounds } from "../../../../../../shared/web/src/viewport/geometry";
import type { CopyPreview } from "../../open/model-copy";
import type { PlatePreview } from "../../open/preview";
import type { PointMm, PrintVolume } from "../../physical-target/catalog";
import { type PhysicalTargetSelection, targetModel, targetOption, targetVolume } from "../../physical-target/selection";
import { type BedFinish, bedBounds, physicalBedGeometry } from "../../placement/physical-bed";
import { plateLines } from "../../placement/plate-grid";

type ReadyPreview = Extract<PlatePreview, { status: "ready" }>;
export type ScreenPlate = {
  readonly title: string;
  readonly volume: PrintVolume | null;
  readonly finish: BedFinish;
};

const selectedViews = new WeakMap<PhysicalTargetSelection, ScreenPlate>();

export function screenPlate(target: PhysicalTargetSelection | null): ScreenPlate | undefined {
  if (!target) return undefined;
  const existing = selectedViews.get(target);
  if (existing) return existing;
  const printer = targetModel(target.modelId);
  const surface = targetOption(printer?.surfaces, target.surfaceId);
  const volume = targetVolume(target.modelId)?.volume ?? null;
  const plate = {
    title: volume
      ? (surface?.name ?? "Surface not known")
      : `${printer?.name ?? "Selected printer"} · Build volume unknown`,
    volume,
    finish: surface?.finish ?? null,
  };
  selectedViews.set(target, plate);
  return plate;
}

function size(points: readonly PointMm[]) {
  const [[x, y], [right, back]] = bedBounds(points);
  return `${Math.round((right - x) * 100) / 100} × ${Math.round((back - y) * 100) / 100} mm`;
}

export function buildPlateLabel(preview: PlatePreview | undefined, plate: ScreenPlate | undefined, outside = false) {
  if (preview?.status !== "ready") return nothing;
  const fromFile = preview.sourceBed === true;
  const title = plate?.title ?? (fromFile ? "From this file" : "Preview grid");
  const dimensions = plate?.volume ? size(plate.volume.outlineMm) : fromFile && !plate ? size(preview.bed) : undefined;
  return html`<p class="slicer-page-build-plate-label" data-build-plate-label ?data-outside=${outside}>${title}${dimensions ? ` · ${dimensions}` : ""}</p>`;
}

const painted = new WeakMap<PrintVolume, Map<BedFinish, ReturnType<typeof physicalBedGeometry>>>();

function paint(volume: PrintVolume, finish: BedFinish) {
  const choices = painted.get(volume) ?? new Map();
  const existing = choices.get(finish);
  if (existing) return existing;
  const geometry = physicalBedGeometry(volume, finish);
  choices.set(finish, geometry);
  painted.set(volume, choices);
  return geometry;
}

export function buildPlateBodies(
  preview: ReadyPreview,
  bodies: readonly ViewBody[],
  copy: CopyPreview | undefined,
  plate: ScreenPlate | undefined,
) {
  const parts = copy ? [...bodies, ...copy.bodies] : bodies;
  if (!plate?.volume) {
    return [...parts, ...(copy?.bed ? plateLines(copy.bed, copy.bounds) : plateLines(preview.bed, preview.area))];
  }
  const { full, guides } = paint(plate.volume, plate.finish);
  const draw = [...parts, ...full];
  if (fitsScene(draw)) return draw;
  const lighter = [...parts, ...guides];
  return fitsScene(lighter) ? lighter : parts;
}

export function buildPlateFit(preview: ReadyPreview, copy: CopyPreview | undefined, plate: ScreenPlate | undefined) {
  // For a physical bed use the drawn scene, not the file's preview extent.
  if (plate?.volume) return undefined;
  return copy ? unionBounds(preview.area, copy.bounds) : preview.area;
}
