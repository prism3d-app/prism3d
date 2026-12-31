import type { OpenWork } from "@prism3d/shared/runtime";
import type { DocumentSnapshot } from "./editor-document";
import { isLibrarySource, type LibraryModel } from "./library";
import type { IntakeSource } from "./part-sources";

export type Source = Blob | LibraryModel;
const snapshotKey = Symbol("editable-snapshot");

/** A token for a captured source and its edits, not a Library save format. */
export type EditableSnapshot = { readonly [snapshotKey]: true };

interface Captured {
  readonly name: string;
  readonly source: Source;
  readonly file: Blob;
  readonly document: DocumentSnapshot;
  readonly sources: readonly IntakeSource[];
}

const snapshots = new WeakMap<EditableSnapshot, Captured>();

export type Resume = Pick<Captured, "document" | "sources">;

export function rememberSnapshot(
  { name, source }: Pick<Captured, "name" | "source">,
  file: Blob,
  document: DocumentSnapshot,
  sources: readonly IntakeSource[],
): EditableSnapshot {
  const token: EditableSnapshot = Object.freeze({ [snapshotKey]: true });
  snapshots.set(token, { name, source, file, document, sources });
  return token;
}

export function capturedSnapshot(token: EditableSnapshot, work?: OpenWork): Captured {
  const captured = snapshots.get(token);
  if (!captured || (work && !fromWork(captured, work))) throw new TypeError("Invalid Slicer snapshot");
  return captured;
}

function fromWork({ source, sources }: Captured, work: OpenWork) {
  if (isLibrarySource(source) && source.runtime.openWork !== work) return false;
  return sources.every(({ library }) => !library || library.runtime.openWork === work);
}
