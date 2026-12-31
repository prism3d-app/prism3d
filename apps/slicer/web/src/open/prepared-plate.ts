import { isRecord, oneOf } from "@prism3d/shared/cad/shape";

export type PreparedPlate =
  | { readonly status: "ready"; readonly encoding: "stl" | "three_mf"; readonly file: Blob }
  | { readonly status: "unavailable" | "too-large" | "unsupported" | "outside-volume" };

// The worker already holds the decoded STL; cap the additional allocation for a submission.
export const PREPARED_STL_BYTES = 32 * 1024 * 1024;
// Keep in sync with the Orca adapter's archive and model-part ceilings.
export const PREPARED_3MF_BYTES = 16 * 1024 * 1024;

const refused = oneOf("unavailable", "unsupported", "too-large");
const encodingOf = oneOf("stl", "three_mf");
const limit = { stl: PREPARED_STL_BYTES, three_mf: PREPARED_3MF_BYTES };

function usable(file: unknown, max: number): file is Blob {
  return file instanceof Blob && file.size > 0 && file.size <= max;
}

export function preparedAnswer(value: unknown): PreparedPlate {
  if (!isRecord(value)) return { status: "unavailable" };
  const { status, encoding, file } = value;
  if (refused(status)) return { status };
  if (status === "ready" && encodingOf(encoding) && usable(file, limit[encoding])) return { status, encoding, file };
  return { status: "unavailable" };
}
