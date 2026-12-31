import type { PrintVolume } from "../physical-target/catalog";
import { volumeFit } from "../physical-target/volume-fit";
import { label } from "./model-summary";
import type { PartRef } from "./part-membership";
import { drawParts } from "./preview-occurrences";
import type { Occurrence } from "./source-parts";

export interface OutsidePart {
  readonly part: PartRef;
  readonly name: string | null;
}

export interface VolumeFit {
  readonly outside: readonly OutsidePart[];
  readonly unverified: boolean;
}

export const unverifiedFit: VolumeFit = { outside: [], unverified: true };

/** The worker evaluates the same transformed leaves as the viewport, without
 * cloning draw buffers or using the preview grid as a build volume. The plate
 * and membership projection have already verified the origins. */
export function projectVolume(parts: Iterable<Occurrence>, volume: PrintVolume): VolumeFit {
  const check = volumeFit(volume);
  const outside: OutsidePart[] = [];
  let unverified = false;
  for (const part of parts) {
    if (!part.printable) continue;
    for (const { body, bounds } of drawParts([part])) {
      const status = check(body, bounds);
      if (status === "unverified") unverified = true;
      if (status !== "outside") continue;
      outside.push({ part: part.ref, name: label(part.name) });
      break;
    }
  }
  return { outside, unverified };
}
