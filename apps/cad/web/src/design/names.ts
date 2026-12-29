import type { Check } from "@prism3d/shared/cad/shape";

/**
 * Where a face came from: the step that made it, its part in that step, and the item that part belongs to when there is
 * one. `s_52de/end` is the far end of an extrusion, and `s_52de/side/line_1` the wall that one line made.
 */
export type FaceName = string;

const faceName = /^s_[a-z0-9]{4,32}\/[a-z]{1,16}(\/[a-z0-9_]{1,32})?$/;

export const isItemName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9_]{1,32}$/.test(value);

export const isFaceName: Check<FaceName> = (value): value is FaceName =>
  typeof value === "string" && faceName.test(value);

export const faceNameOf = (step: string, part: string, item?: string): FaceName =>
  item === undefined ? `${step}/${part}` : `${step}/${part}/${item}`;

/** The step a face comes from. */
export const faceStep = (name: FaceName) => name.slice(0, name.indexOf("/"));
