import { expect, test } from "bun:test";
import { bodyId } from "@prism3d/shared/viewport";
import { render } from "lit";
import type { CopyPreview } from "../../../open/model-copy";
import type { PlatePreview } from "../../../open/preview";
import type { PrintVolume } from "../../../physical-target/catalog";
import { physicalBedGeometry } from "../../../placement/physical-bed";
import { buildPlateBodies, buildPlateFit, buildPlateLabel, screenPlate } from "../build-plate-view";

const preview: Extract<PlatePreview, { status: "ready" }> = {
  status: "ready",
  bodies: [],
  occurrences: [],
  bed: [
    [0, 0],
    [50, 0],
    [50, 25],
    [0, 25],
  ],
  area: [
    [0, 0, 0],
    [50, 25, 0],
  ],
};
const mini = { modelId: "bambu-a1-mini", surfaceId: null, nozzleId: null };

const draws = (id: string, bodies: ReturnType<typeof buildPlateBodies>): number[] =>
  Array.from(bodies.find((body) => body.id === `area:${id}`)?.geometry.points ?? []);

test("a physical viewport draws catalog coordinates rather than the import or the copy preview bed", () => {
  const physical = screenPlate(mini);
  const copy: CopyPreview = { scene: preview, bodies: [], bed: preview.bed, bounds: preview.area };
  const fallback = buildPlateBodies(preview, [], copy, screenPlate(null));
  const known = buildPlateBodies(preview, [], copy, physical);
  expect(draws("outline", fallback).slice(9, 12)).toEqual([50, 0, 0]);
  expect(draws("outline", known).slice(9, 12)).toEqual([180, 0, 0]);
  expect(draws("axis-z", known).slice(0, 3)).toEqual([0, 0, 0]);
  expect(draws("texture", known)).toHaveLength(0);
  expect(buildPlateFit(preview, copy, physical)).toBeUndefined();
  expect(buildPlateFit(preview, copy, undefined)).toEqual(preview.area);
  expect(screenPlate(mini)).toBe(physical);
  expect(buildPlateBodies(preview, [], undefined, physical).at(-1)).toBe(known.at(-1));
});

test("labels distinguish reported physical size, unknown size, file bed and preview grid", () => {
  const root = document.createElement("div");
  render(buildPlateLabel(undefined, undefined), root);
  expect(root.querySelector("[data-build-plate-label]")).toBeNull();
  render(buildPlateLabel(preview, undefined), root);
  expect(root.textContent).toBe("Preview grid");
  render(buildPlateLabel({ ...preview, sourceBed: true }, undefined), root);
  expect(root.textContent).toBe("From this file · 50 × 25 mm");
  render(buildPlateLabel({ ...preview, sourceBed: true }, screenPlate(mini), true), root);
  expect(root.querySelector("[data-outside]")?.textContent).toBe("Surface not known · 180 × 180 mm");
  const unknown = { ...mini, modelId: "missing" };
  render(buildPlateLabel({ ...preview, sourceBed: true }, screenPlate(unknown)), root);
  expect(root.textContent).toBe("Selected printer · Build volume unknown");
});

test("finish leaves the outline and origin intact; the surface fill does not span a notch", () => {
  const volume: PrintVolume = {
    outlineMm: [
      [-5, 0],
      [35, 0],
      [35, 40],
      [25, 40],
      [25, 10],
      [5, 10],
      [5, 40],
      [-5, 40],
    ],
    keepOutsMm: [
      [
        [0, 0],
        [5, 0],
        [5, 8],
        [0, 8],
      ],
    ],
    heightMm: 90,
  };
  const smooth = physicalBedGeometry(volume, "smooth").full;
  const textured = physicalBedGeometry(volume, "textured").full;
  const satin = physicalBedGeometry(volume, "satin").full;
  const plain = physicalBedGeometry(volume, null).full;
  expect(draws("outline", textured)).toEqual(draws("outline", smooth));
  expect(draws("outline", satin)).toEqual(draws("outline", plain));
  expect(satin[0]?.color).not.toEqual(plain[0]?.color);
  expect(draws("texture", smooth)).toEqual([]);
  expect(draws("texture", textured).length).toBeGreaterThan(50);
  expect(draws("keep-out:0", smooth).length).toBeGreaterThan(24);
  expect(textured.find((body) => body.id === "area:surface")?.color).not.toEqual(smooth[0]?.color);
  const vertices = draws("surface", smooth);
  for (let i = 0; i < vertices.length; i += 9) {
    const triangle = vertices.slice(i, i + 9);
    if (triangle[1] === 0 || triangle[4] === 0 || triangle[7] === 0) continue;
    const xs = [triangle[0], triangle[3], triangle[6]].map((x) => x ?? 0);
    expect(Math.max(...xs) <= 5 || Math.min(...xs) >= 25).toBe(true);
  }
});

test("capacity for parts takes precedence over physical bed decoration", () => {
  const geometry = { points: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]) };
  const parts = Array.from({ length: 2_048 }, (_, i) => ({ id: bodyId(String(i)), geometry }));
  expect(buildPlateBodies(preview, parts, undefined, screenPlate(mini))).toBe(parts);
  const roomForGuides = parts.slice(0, 2_043);
  const guides = buildPlateBodies(preview, roomForGuides, undefined, screenPlate(mini));
  expect(draws("outline", guides).length).toBeGreaterThan(0);
  expect(draws("surface", guides)).toHaveLength(0);
});
