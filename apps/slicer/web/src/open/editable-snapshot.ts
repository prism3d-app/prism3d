import type { OpenWork } from "@prism3d/shared/runtime";
import type { DocumentSnapshot, EditorDocument } from "./editor-document";
import { isLibrarySource, type LibraryError, type LibraryModel } from "./library";
import { followLibraryRevision, libraryEditing } from "./library-editing";
import type { OpenModel } from "./open-model";
import type { IntakeSource, PartSources } from "./part-sources";
import type { Ready } from "./worker-side";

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
  readonly baseline?: DocumentSnapshot;
  readonly scope?: { readonly work: OpenWork; readonly signal: AbortSignal; readonly base?: LibraryModel };
}

const snapshots = new WeakMap<EditableSnapshot, Captured>();

export type Resume = Pick<Captured, "document" | "sources" | "baseline" | "scope">;

export function openEditableDocument(editor: EditorDocument, { plates, document, format }: Ready, resume?: Resume) {
  const baseline = resume?.baseline ?? document;
  editor.open(plates, resume && structuredClone(resume.document), baseline, format !== "3mf");
}

type Reopened = { readonly resume?: Resume | undefined } | LibraryError | "failed";

/** Ordinary device opens stay synchronous. Recovery only reads a Library lock before restoring the overlay. */
export function prepareReopen(model: OpenModel, resume?: Resume): Reopened | Promise<Reopened> {
  const library = resume?.scope?.base ?? model.library;
  return library ? prepareLibraryReopen(model, library, resume) : restoreParts(model, resume);
}

async function prepareLibraryReopen(model: OpenModel, library: LibraryModel, resume?: Resume): Promise<Reopened> {
  const preview = !!resume?.scope || library.readOnlyOnOpen === true;
  await followLibraryRevision(model, library.runtime, library.saved, model.editingChanged, preview);
  if (model.signal.aborted) return "library-access";
  if (resume?.scope && libraryEditing(model)?.state !== "preview") return resume.baseline ? "library-unavailable" : {};
  return restoreParts(model, resume);
}

function restoreParts(model: OpenModel, resume?: Resume): Reopened | Promise<Reopened> {
  if (!resume?.sources.length) return { resume };
  return model.parts.sources.restore(resume.sources).then((status) => (status === "ready" ? { resume } : status));
}

export function rememberSnapshot(
  { name, source }: Pick<Captured, "name" | "source">,
  file: Blob,
  document: DocumentSnapshot,
  sources: readonly IntakeSource[],
  scope?: Captured["scope"],
  baseline?: DocumentSnapshot,
): EditableSnapshot {
  const token: EditableSnapshot = Object.freeze({ [snapshotKey]: true });
  snapshots.set(token, {
    name,
    source,
    file,
    document,
    sources,
    ...(scope && { scope }),
    ...(baseline && { baseline }),
  });
  return token;
}

export function captureEditorSnapshot(
  model: Pick<OpenModel, "name" | "source">,
  file: Blob,
  editor: EditorDocument,
  sources: PartSources,
  checkpoint: boolean,
) {
  const document = editor.snapshot();
  const baseline = checkpoint ? editor.snapshot(true) : undefined;
  return rememberSnapshot(model, file, document, sources.snapshot(document, baseline), undefined, baseline);
}

export function capturedSnapshot(token: EditableSnapshot, work?: OpenWork): Captured {
  const captured = snapshots.get(token);
  if (!captured || captured.scope?.signal.aborted || (work && !fromWork(captured, work)))
    throw new TypeError("Invalid Slicer snapshot");
  return captured;
}

export function bindRecoveredSession(model: OpenModel, scope: Resume["scope"]) {
  if (scope)
    scope.signal.addEventListener("abort", () => scope.work.close(model), { once: true, signal: model.signal });
}

function fromWork({ source, sources, scope }: Captured, work: OpenWork) {
  if (scope && scope.work !== work) return false;
  if (isLibrarySource(source) && source.runtime.openWork !== work) return false;
  return sources.every(({ library }) => !library || library.runtime.openWork === work);
}
