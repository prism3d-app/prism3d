import type { PrintVolume } from "./catalog";

export interface ValidationVolume {
  readonly kind: "reference" | "target";
  readonly name: string;
  readonly volume: PrintVolume;
}

const u1 = "Snapmaker U1";

/** The qualified Orca stock U1 envelope in machine coordinates; see sources.md. */
export const referenceVolume: ValidationVolume = {
  kind: "reference",
  name: `${u1} (0.4 mm)`,
  volume: {
    outlineMm: [
      [0.5, 1],
      [270.5, 1],
      [270.5, 271],
      [0.5, 271],
    ],
    keepOutsMm: [],
    heightMm: 270.05,
  },
};

/** An engine target is not a physical printer assignment. An unrelated tuple
 * gets unknown geometry, not the U1 reference. */
export function engineVolume(printer: string, nozzleMicrons: number, maker?: string): ValidationVolume | null {
  return printer === u1 && nozzleMicrons === 400 && (maker === undefined || maker === "other") ? referenceVolume : null;
}
