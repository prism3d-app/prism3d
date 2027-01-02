import { hardwareCatalog as data } from "@prism3d/shared/hardware-catalog";

export type PointMm = readonly [x: number, y: number];
export type PolygonMm = readonly [PointMm, PointMm, PointMm, ...PointMm[]];

export interface PrintVolume {
  // Coordinates are relative to the model's machine (0, 0), not a centered viewport.
  readonly outlineMm: PolygonMm;
  /** Published fixed XY keep-outs, if any. */
  readonly keepOutsMm: readonly PolygonMm[];
  readonly heightMm: number;
}

export interface CatalogOption {
  readonly id: string;
  readonly name: string;
}

export interface CatalogSurface extends CatalogOption {
  readonly finish: "smooth" | "textured" | "satin" | null;
}

export interface CatalogNozzle extends CatalogOption {
  readonly diameterMicrons: number;
  readonly material: string | null;
  readonly flow: string | null;
}

export interface CatalogModel extends CatalogOption {
  readonly brand: CatalogOption;
  readonly volume: PrintVolume | null;
  readonly surfaces: readonly CatalogSurface[];
  readonly nozzles: readonly CatalogNozzle[];
}

function polygon(points: number[][]): PolygonMm {
  return points as [[number, number], [number, number], [number, number], ...[number, number][]];
}

// The checked-in projection is generated and validated against one pinned release.
export const physicalTargetCatalog: {
  readonly version: string;
  readonly credits: typeof data.credits;
  readonly models: readonly CatalogModel[];
} = {
  version: data.version,
  credits: data.credits,
  models: data.models.map(({ surfaces, volume, ...model }) => ({
    ...model,
    surfaces: surfaces.map(
      ({ finish, ...surface }): CatalogSurface => ({
        ...surface,
        finish: finish === "smooth" || finish === "textured" || finish === "satin" ? finish : null,
      }),
    ),
    volume: volume && {
      outlineMm: polygon(volume.outlineMm),
      keepOutsMm: volume.keepOutsMm.map(polygon),
      heightMm: volume.heightMm,
    },
  })),
};
