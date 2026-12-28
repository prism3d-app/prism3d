import { afterEach, expect, spyOn, test } from "bun:test";
import { type BrowserRuntime, type ReadValue, RuntimeError } from "@prism3d/shared/runtime";
import { cleanupProjectsFixture, projectsFixture } from "../../screen/__tests__/fixture";
import { LibraryReadError, projectsOwner } from "../../screen/owner";
import { type NoteChange, notesResource, type ProjectNote, validNoteText, writeNote } from "../api";

afterEach(cleanupProjectsFixture);

const project = "mount/one";
const notesPath = "/api/projects/library/mount%2Fone/notes";
const note: ProjectNote = {
  id: "note/one",
  text: "Deburr the mount",
  visibility: "personal",
  is_author: true,
  created_at: "2026-05-18T12:00:00Z",
};
const sharedNote: ProjectNote = { ...note, id: "note-two", text: "Use brass inserts", visibility: "workspace" };
const add: NoteChange = { kind: "add", text: note.text };
const publish: NoteChange = { kind: "visibility", id: note.id, visibility: "workspace" };
const notePath = `${notesPath}/note%2Fone`;

type NotesValue = Extract<ReadValue<readonly ProjectNote[]>, { status: "ready" | "failed" }>;

async function read(runtime: BrowserRuntime, visit = "visit-one") {
  const result = Promise.withResolvers<NotesValue>();
  const reader = runtime.watch(notesResource(project, visit), (value) => {
    if (value.status === "ready" || value.status === "failed") result.resolve(value);
  });
  try {
    return await result.promise;
  } finally {
    reader.unsubscribe();
  }
}

function write(runtime: BrowserRuntime, change: NoteChange, signal = new AbortController().signal) {
  return runtime.mutate<NoteChange, ProjectNote>(
    {
      owner: projectsOwner,
      record: () => ["project-notes", project],
      write: (action, context) => writeNote(project, action, context, signal),
    },
    change,
  );
}

test("an open visit reads its own notes and other authors' shared notes without the browser cache", async () => {
  const colleague = { ...sharedNote, is_author: false };
  const api = projectsFixture({
    [`GET ${notesPath}`]: (_sent, init) => {
      expect(init.cache).toBe("no-store");
      return { body: { notes: [note, colleague] } };
    },
  });
  expect(notesResource(project, "visit-one")).toMatchObject({
    key: ["project-notes", project, "visit-one"],
    oneVisit: true,
    staleTime: 0,
    reportRefreshing: true,
    pollWhileDisconnected: 5_000,
  });
  expect(await read(api.runtime)).toEqual({ status: "ready", data: [note, colleague], refreshing: false });
  api.route(`GET ${notesPath}`, { body: { notes: [] } });
  expect(await read(api.runtime, "visit-two")).toEqual({ status: "ready", data: [], refreshing: false });
});

test("a refused notes read reports the HTTP status and a later read can recover", async () => {
  const api = projectsFixture({ [`GET ${notesPath}`]: { status: 403 } });
  const result = await read(api.runtime);
  expect(result).toMatchObject({ status: "failed", data: undefined, error: { status: 403 } });
  if (result.status === "failed") expect(result.error).toBeInstanceOf(LibraryReadError);
  api.route(`GET ${notesPath}`, { body: { notes: [note] } });
  expect(await read(api.runtime)).toEqual({ status: "ready", data: [note], refreshing: false });
});

test.each([
  { scenario: "a bare list", body: [note] },
  { scenario: "malformed JSON", body: new Blob(["{"]) },
  { scenario: "a missing ID", body: { notes: [note, { ...sharedNote, id: undefined }] } },
  { scenario: "a blank timestamp", body: { notes: [note, { ...sharedNote, created_at: "" }] } },
  { scenario: "an unknown visibility", body: { notes: [note, { ...sharedNote, visibility: "public" }] } },
  { scenario: "non-boolean authorship", body: { notes: [note, { ...sharedNote, is_author: "false" }] } },
  {
    scenario: "another author's personal note",
    body: { notes: [note, { ...sharedNote, visibility: "personal", is_author: false }] },
  },
  { scenario: "a repeated ID", body: { notes: [note, { ...sharedNote, id: note.id }] } },
])("a list with $scenario is rejected in full", async ({ body }) => {
  const api = projectsFixture({ [`GET ${notesPath}`]: { body } });
  const result = await read(api.runtime);
  expect(result).toEqual({ status: "failed", data: undefined, error: expect.any(Error) });
  if (result.status === "failed") expect(result.error.constructor).toBe(Error);
});

test("a signed-out visitor cannot contact the notes API to read, add or share notes", async () => {
  const api = projectsFixture({}, { session: null });
  const values: ReadValue<readonly ProjectNote[]>[] = [];
  const reader = api.runtime.watch(notesResource(project, "signed-out"), (value) => values.push(value));
  reader.unsubscribe();
  expect(values).toEqual([{ status: "signed-out" }]);
  await expect(write(api.runtime, add)).rejects.toMatchObject({ code: "signed-out" });
  await expect(write(api.runtime, publish)).rejects.toMatchObject({ code: "signed-out" });
  expect(api.requests).toEqual([]);
});

test.each([
  { scenario: "only whitespace", text: "\u0085 \t\n", valid: false },
  { scenario: "a NUL character", text: "test\0note", valid: false },
  { scenario: "4,000 UTF-8 bytes after trimming", text: ` \n${"é".repeat(2_000)} \n`, valid: true },
  { scenario: "4,001 UTF-8 bytes", text: `${"é".repeat(2_000)}a`, valid: false },
])("note text with $scenario has validity $valid", ({ text, valid }) => {
  expect(validNoteText(text)).toBe(valid);
});

test("creation posts only the trimmed text and returns the confirmed personal note", async () => {
  const api = projectsFixture({
    [`POST ${notesPath}`]: ({ body, headers }) => {
      expect(body).toEqual({ text: "Deburr the mount" });
      expect(headers.get("Content-Type")).toBe("application/json");
      return { status: 201, body: note };
    },
  });
  expect(await write(api.runtime, { kind: "add", text: `\t${note.text}\u0085` })).toEqual(note);
});

test("invalid note text is refused before a write goes out", async () => {
  const api = projectsFixture();
  await expect(write(api.runtime, { kind: "add", text: "\0" })).rejects.toBeInstanceOf(Error);
  expect(api.requests).toEqual([]);
});

test("a visibility change patches the exact note and returns the confirmed replacement", async () => {
  const confirmed: ProjectNote = { ...note, visibility: "workspace" };
  const api = projectsFixture({
    [`PATCH ${notePath}`]: ({ body, headers }) => {
      expect(body).toEqual({ visibility: "workspace" });
      expect(headers.get("Content-Type")).toBe("application/json");
      return { body: confirmed };
    },
  });
  expect(await write(api.runtime, publish)).toEqual(confirmed);
});

test.each([
  { scenario: "different text", status: 201, body: { ...note, text: "Another note" } },
  { scenario: "workspace scope", status: 201, body: { ...note, visibility: "workspace" } },
  { scenario: "a nonauthor personal note", status: 201, body: { ...note, is_author: false } },
  { scenario: "an unexpected success status", status: 200, body: note },
])("creation does not accept $scenario as confirmation", async ({ status, body }) => {
  const api = projectsFixture({ [`POST ${notesPath}`]: { status, body } });
  const result = write(api.runtime, add);
  await expect(result).rejects.toBeInstanceOf(Error);
  await expect(result).rejects.not.toBeInstanceOf(LibraryReadError);
});

test.each([
  { scenario: "the wrong note", body: { ...note, id: "different", visibility: "workspace" } },
  { scenario: "the old visibility", body: note },
  { scenario: "another author's note", body: { ...note, visibility: "workspace", is_author: false } },
])("a visibility change does not accept $scenario as confirmation", async ({ body }) => {
  const api = projectsFixture({ [`PATCH ${notePath}`]: { body } });
  const result = write(api.runtime, publish);
  await expect(result).rejects.toBeInstanceOf(Error);
  await expect(result).rejects.not.toBeInstanceOf(LibraryReadError);
});

test.each([
  { route: `POST ${notesPath}`, change: add, status: 400 },
  { route: `PATCH ${notePath}`, change: publish, status: 404 },
])("a refused $route reports HTTP $status", async ({ route, change, status }) => {
  const api = projectsFixture({ [route]: { status } });
  const result = write(api.runtime, change);
  await expect(result).rejects.toBeInstanceOf(LibraryReadError);
  await expect(result).rejects.toMatchObject({ status });
});

function pendingReply() {
  const sent = Promise.withResolvers<AbortSignal | null>();
  const answer = Promise.withResolvers<{ status: number; body: ProjectNote }>();
  return {
    sent: sent.promise,
    reply: () => answer.resolve({ status: 201, body: note }),
    handler: (_sent: unknown, { signal }: RequestInit) => {
      sent.resolve(signal ?? null);
      return answer.promise;
    },
  };
}

test.each(["visit", "session"])("ending the %s cancels the notes write in flight", async (ending) => {
  const pending = pendingReply();
  const api = projectsFixture({ [`POST ${notesPath}`]: pending.handler });
  const visit = new AbortController();
  const result = write(api.runtime, add, visit.signal);
  const signal = await pending.sent;
  try {
    if (ending === "visit") {
      visit.abort();
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
    } else {
      api.runtime.setSession(null);
      await expect(result).rejects.toBeInstanceOf(RuntimeError);
      await expect(result).rejects.toMatchObject({ code: "session-changed" });
    }
    expect(signal?.aborted).toBe(true);
  } finally {
    pending.reply();
  }
});

test.each(["read", "write"])("a stalled notes %s is bounded by the request timeout", async (operation) => {
  const pending = pendingReply();
  const api = projectsFixture({ [`${operation === "read" ? "GET" : "POST"} ${notesPath}`]: pending.handler });
  const timeout = new AbortController();
  const clock = spyOn(AbortSignal, "timeout").mockImplementation(() => timeout.signal);
  try {
    const result = operation === "read" ? read(api.runtime) : write(api.runtime, add);
    const signal = await pending.sent;
    expect(clock).toHaveBeenCalledWith(15_000);
    const error = new DOMException("Timed out", "TimeoutError");
    timeout.abort(error);
    if (operation === "read") {
      expect(await result).toEqual({ status: "failed", data: undefined, error });
    } else {
      await expect(result).rejects.toBe(error);
    }
    expect(signal?.aborted).toBe(true);
  } finally {
    pending.reply();
    clock.mockRestore();
  }
});
