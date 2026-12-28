import type { RequestContext, Resource } from "@prism3d/shared/runtime";
import { projectApi } from "../screen/library";
import { json, LibraryReadError, projectsOwner } from "../screen/owner";

export type NoteVisibility = "personal" | "workspace";

export interface ProjectNote {
  readonly id: string;
  readonly text: string;
  readonly visibility: NoteVisibility;
  readonly is_author: boolean;
  readonly created_at: string;
}

export type NoteChange =
  | { readonly kind: "add"; readonly text: string }
  | { readonly kind: "visibility"; readonly id: string; readonly visibility: NoteVisibility };

const MAX_NOTE_BYTES = 4_000;
const NOTE_RECHECK_MS = 5_000;
const REQUEST_TIMEOUT_MS = 15_000;
const utf8 = new TextEncoder();

function noteText(text: string) {
  // Match Rust's str::trim: its Unicode whitespace set differs from String.trim().
  const trimmed = text.replace(/^\p{White_Space}+|(\P{White_Space})\p{White_Space}+$/gu, "$1");
  return trimmed && !trimmed.includes("\0") && utf8.encode(trimmed).length <= MAX_NOTE_BYTES ? trimmed : undefined;
}

export function validNoteText(text: string): boolean {
  return noteText(text) !== undefined;
}

export function notesResource(project: string, visit: string): Resource<readonly ProjectNote[]> {
  return {
    owner: projectsOwner,
    key: ["project-notes", project, visit],
    oneVisit: true,
    staleTime: 0,
    reportRefreshing: true,
    // Projects has no change stream; recheck visibility while the notes are on screen.
    pollWhileDisconnected: NOTE_RECHECK_MS,
    async read(context) {
      requireMember(context);
      return decodeNotes(await requestJson(context, `${projectApi(project)}/notes`, 200));
    },
  };
}

export async function writeNote(
  project: string,
  change: NoteChange,
  context: RequestContext,
  signal: AbortSignal,
): Promise<ProjectNote> {
  requireMember(context);
  const path = `${projectApi(project)}/notes`;
  return change.kind === "add"
    ? createNote(context, path, change.text, signal)
    : changeVisibility(context, path, change, signal);
}

async function createNote(context: RequestContext, path: string, draft: string, signal: AbortSignal) {
  const text = noteText(draft);
  if (text === undefined) throw new Error("Invalid project note text");
  const note = decodeNote(await requestJson(context, path, 201, { ...json("POST", { text }), signal }));
  if (!note.is_author || note.visibility !== "personal" || note.text !== text) {
    throw new Error("Project note creation did not confirm the requested personal note");
  }
  return note;
}

async function changeVisibility(
  context: RequestContext,
  path: string,
  { id, visibility }: Extract<NoteChange, { kind: "visibility" }>,
  signal: AbortSignal,
) {
  const reply = await requestJson(context, `${path}/${encodeURIComponent(id)}`, 200, {
    ...json("PATCH", { visibility }),
    signal,
  });
  const note = decodeNote(reply);
  if (!note.is_author || note.id !== id || note.visibility !== visibility) {
    throw new Error("Project note visibility change did not confirm the requested note and visibility");
  }
  return note;
}

function requireMember({ session }: RequestContext) {
  if (session.access.role === "guest") throw new LibraryReadError(401);
}

async function requestJson(
  context: RequestContext,
  path: string,
  status: number,
  init?: RequestInit,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = AbortSignal.any(init?.signal ? [context.signal, timeout, init.signal] : [context.signal, timeout]);
  signal.throwIfAborted();
  const response = await context.request(path, { ...init, signal });
  signal.throwIfAborted();
  if (!response.ok) throw new LibraryReadError(response.status);
  if (response.status !== status) throw new Error(`Unexpected project notes response status (${response.status})`);
  try {
    const body: unknown = await response.json();
    signal.throwIfAborted();
    return body;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Invalid JSON in project notes response", { cause: error });
    throw error;
  }
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function decodeNote(value: unknown): ProjectNote {
  if (!isObject(value)) throw new Error("Expected a project note object");
  const { visibility, is_author } = value;
  const fields = noteFields(value);
  if (visibility !== "personal" && visibility !== "workspace") throw new Error("Invalid project note visibility");
  if (typeof is_author !== "boolean" || (visibility === "personal" && !is_author)) {
    throw new Error("Invalid project note authorship");
  }
  return { ...fields, visibility, is_author };
}

function noteFields({ id, text, created_at }: Readonly<Record<string, unknown>>) {
  if (!nonBlank(id) || typeof text !== "string" || !validNoteText(text) || !nonBlank(created_at)) {
    throw new Error("Invalid project note ID, text or timestamp");
  }
  return { id, text, created_at };
}

function decodeNotes(value: unknown): readonly ProjectNote[] {
  if (!isObject(value) || !Array.isArray(value["notes"])) throw new Error("Expected a project notes list");
  const ids = new Set<string>();
  return value["notes"].map((item: unknown) => {
    const note = decodeNote(item);
    if (ids.has(note.id)) throw new Error("Duplicate project note ID");
    ids.add(note.id);
    return note;
  });
}
