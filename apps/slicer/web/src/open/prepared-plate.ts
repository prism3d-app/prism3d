export type PreparedPlate =
  | { readonly status: "ready"; readonly encoding: "stl" | "three_mf"; readonly file: Blob }
  | { readonly status: "unavailable" | "too-large" | "unsupported" };

// The worker already holds the decoded STL; cap the additional allocation for a submission.
export const PREPARED_STL_BYTES = 32 * 1024 * 1024;
// Keep in sync with the Orca adapter's archive and model-part ceilings.
export const PREPARED_3MF_BYTES = 16 * 1024 * 1024;

export function preparedAnswer(value: unknown): PreparedPlate {
  if (!value || typeof value !== "object" || !("status" in value)) return { status: "unavailable" };
  const { status } = value;
  if (status === "unavailable" || status === "unsupported" || status === "too-large") return { status };
  if (status !== "ready" || !("encoding" in value) || !("file" in value)) return { status: "unavailable" };
  const { encoding, file } = value;
  if (!(file instanceof Blob) || !file.size) return { status: "unavailable" };
  if (encoding === "stl" && file.size <= PREPARED_STL_BYTES) return { status, encoding, file };
  if (encoding === "three_mf" && file.size <= PREPARED_3MF_BYTES) return { status, encoding, file };
  return { status: "unavailable" };
}
