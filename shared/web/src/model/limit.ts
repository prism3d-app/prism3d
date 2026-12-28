import { ArchiveError } from "../archive";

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
