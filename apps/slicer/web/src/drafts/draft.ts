import { type SavedRevision, sameRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { capturedSnapshot, type EditableSnapshot, rememberSnapshot } from "../open/editable-snapshot";
import type { DocumentSnapshot } from "../open/editor-document";
import { isLibrarySource, type LibraryModel } from "../open/library";
import { currentLibraryRevision } from "../open/library-save";
import { openedInSession } from "../open/model-reader";
import type { OpenModel } from "../open/open-model";
import type { IntakeSource } from "../open/part-sources";

export const DRAFT_TTL = 24 * 60 * 60 * 1000;
export const MAX_DRAFT_BYTES = 128 * 1024 * 1024;
export const MAX_DRAFT_SOURCES = 32;

export interface DraftAccess {
  readonly runtime: BrowserRuntime;
  readonly profile: string;
  readonly signal: AbortSignal;
  readonly current: () => boolean;
}

/** Shared or unverified sessions can keep an open editor, but must never write or read persistent drafts. */
export function personalDraftAccess(runtime: BrowserRuntime): DraftAccess | undefined {
  const session = runtime.session;
  const signal = runtime.sessionSignal;
  if (!session?.remembered || !signal) return;
  return { runtime, profile: session.access.profile, signal, current: () => !signal.aborted };
}

export interface DraftIdentity {
  readonly id: string;
  readonly stamp: string;
  readonly editedAt: number;
}

export interface DraftInfo extends DraftIdentity {
  readonly version: 1;
  readonly profile: string;
  readonly name: string;
  readonly bytes: number;
  readonly base?: SavedRevision;
}

export type DraftSource = Blob | SavedRevision;

export interface DraftPart {
  readonly id: number;
  readonly name: string;
  readonly source: DraftSource;
}

export interface DraftPayload {
  readonly source: DraftSource;
  readonly document: DocumentSnapshot;
  readonly sources: readonly DraftPart[];
  readonly baseline?: DocumentSnapshot;
}

export interface Draft {
  readonly info: DraftInfo;
  readonly payload: DraftPayload;
}

export type DraftCapture =
  { readonly status: "ready"; readonly draft: Draft } | { readonly status: "unavailable" | "too-large" };

const draftSource = (file: Blob, library?: LibraryModel): DraftSource => (library ? library.saved : file);

function captureInputs(access: DraftAccess, model: OpenModel) {
  const base = currentLibraryRevision(model, access.runtime);
  const checkpoint = !!base && !sameRevision(base, model.library?.saved);
  const snapshot = model.editableSnapshot(checkpoint);
  return snapshot && { captured: capturedSnapshot(snapshot, access.runtime.openWork), base };
}

/** Store the document as edited, plus device bytes or an inert Library revision reference for each input. */
export function captureDraft(access: DraftAccess, model: OpenModel, identity: DraftIdentity): DraftCapture {
  const { runtime } = access;
  if (!openedInSession(model, access.signal) || !runtime.openWork.sessions.includes(model) || !model.history.discard)
    return { status: "unavailable" };
  const inputs = captureInputs(access, model);
  if (!inputs) return { status: "unavailable" };
  const { file, sources } = inputs.captured;
  const inputBytes = file.size + sources.reduce((sum, entry) => sum + entry.file.size, 0);
  if (inputBytes > MAX_DRAFT_BYTES || sources.length > MAX_DRAFT_SOURCES) return { status: "too-large" };
  return { status: "ready", draft: record(access.profile, identity, inputs) };
}

function record(
  profile: string,
  identity: DraftIdentity,
  { captured, base }: NonNullable<ReturnType<typeof captureInputs>>,
): Draft {
  const { name, source, file, document, sources, baseline } = captured;
  const original = draftSource(file, isLibrarySource(source) ? source : undefined);
  const parts = sources.map(({ id, name, file, library }) => ({ id, name, source: draftSource(file, library) }));
  const bytes = localBytes(original) + parts.reduce((sum, part) => sum + localBytes(part.source), 0);
  return {
    info: { ...identity, version: 1, profile, name, bytes, ...(base && { base }) },
    payload: { source: original, document, sources: parts, ...(baseline && { baseline }) },
  };
}

export function localBytes(source: DraftSource) {
  return source instanceof Blob ? source.size : 0;
}

/** The caller has resolved and re-read the inputs under this session before minting a reopen token. */
export function draftSnapshot(
  access: DraftAccess,
  { info, payload }: Draft,
  source: Blob | LibraryModel,
  file: Blob,
  sources: readonly IntakeSource[],
  now: number,
  base?: LibraryModel,
): EditableSnapshot | undefined {
  if (!availableDraft(access, info, now)) return;
  return rememberSnapshot(
    { name: info.name, source },
    file,
    payload.document,
    sources,
    {
      work: access.runtime.openWork,
      signal: access.signal,
      ...(base && { base }),
    },
    payload.baseline,
  );
}

export function availableDraft(access: DraftAccess, info: DraftInfo, now: number) {
  return access.current() && info.profile === access.profile && draftIsCurrent(info, now);
}

export function draftIsCurrent({ editedAt }: DraftIdentity, now: number) {
  return editedAt <= now && now - editedAt < DRAFT_TTL;
}
