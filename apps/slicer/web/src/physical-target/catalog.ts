export type PrinterModelId = string;
export type SurfaceId = string;
export type NozzleDiameterMicrons = number;
export type PointMm = readonly [x: number, y: number];
export type PolygonMm = readonly [PointMm, PointMm, PointMm, ...PointMm[]];

export interface PrintVolume {
  // Coordinates are relative to the model's machine (0, 0), not a centered viewport.
  readonly outlineMm: PolygonMm;
  /** Empty means the stock envelope has no fixed XY keep-outs. */
  readonly keepOutsMm: readonly PolygonMm[];
  readonly heightMm: number;
}

interface Surface {
  readonly id: SurfaceId;
  readonly name: string;
}

interface Nozzle {
  readonly diameterMicrons: NozzleDiameterMicrons;
  readonly material: "stainless-steel" | "hardened-steel";
  readonly flow: "standard" | "high-flow";
}

export interface CatalogModel {
  /** The existing Printers model ID, never a display label or a fleet printer ID. */
  readonly id: PrinterModelId;
  readonly name: string;
  readonly volume: PrintVolume;
  readonly surfaces: readonly Surface[];
  readonly nozzles: readonly Nozzle[];
  /** Factory suggestions for manual setup, not evidence of installed hardware. */
  readonly factoryDefaults: { readonly surface: Surface; readonly nozzle: Nozzle };
}

const texturedPei: Surface = { id: "textured-pei", name: "Textured PEI" };
const smoothPei: Surface = { id: "smooth-pei", name: "Smooth PEI" };
const engineering: Surface = { id: "bambu-engineering", name: "Bambu Engineering" };

const stockNozzle: Nozzle = { diameterMicrons: 400, material: "stainless-steel", flow: "standard" };
const standardNozzles: readonly Nozzle[] = [
  { diameterMicrons: 200, material: "stainless-steel", flow: "standard" },
  stockNozzle,
  { diameterMicrons: 400, material: "hardened-steel", flow: "standard" },
  { diameterMicrons: 600, material: "hardened-steel", flow: "standard" },
  { diameterMicrons: 800, material: "hardened-steel", flow: "standard" },
];
const factoryDefaults = { surface: texturedPei, nozzle: stockNozzle };

/** Reviewed physical targets only. See sources.md before adding or changing a row. */
export const physicalTargetCatalog: { readonly version: number; readonly models: readonly CatalogModel[] } = {
  version: 1,
  models: [
    {
      id: "bambu-a1-mini",
      name: "Bambu Lab A1 mini",
      volume: {
        outlineMm: [
          [0, 0],
          [180, 0],
          [180, 180],
          [0, 180],
        ],
        keepOutsMm: [],
        heightMm: 180,
      },
      surfaces: [texturedPei, smoothPei],
      nozzles: standardNozzles,
      factoryDefaults,
    },
    {
      id: "bambu-p1s",
      name: "Bambu Lab P1S",
      volume: {
        outlineMm: [
          [0, 0],
          [256, 0],
          [256, 256],
          [0, 256],
        ],
        keepOutsMm: [
          [
            [0, 0],
            [18, 0],
            [18, 28],
            [0, 28],
          ],
        ],
        heightMm: 250,
      },
      surfaces: [texturedPei, engineering],
      nozzles: standardNozzles,
      factoryDefaults,
    },
  ],
};
