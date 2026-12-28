import { ArchiveError } from "../archive";

// Nine levels of four-way splits: 262,144 leaves (up to four hex digits each) and 87,381 branch digits.
export const FACE_VALUE_LENGTH = 2 * 1024 * 1024;

export type ModelLimit =
  | "file"
  | "paint"
  | "metadata"
  | "points"
  | "triangles"
  | "instances"
  | "objects"
  | "annotations";

export class LimitError extends ArchiveError {
  constructor(
    path: string,
    readonly limit: ModelLimit,
  ) {
    super("too-large", path);
  }
}
