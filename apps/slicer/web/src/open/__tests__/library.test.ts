import { expect, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { type LibraryModel, libraryDownload, readLibraryModel } from "../library";
import { ModelReader } from "../open-model";
import type { FromWorker } from "../worker-side";

const chosen: SavedRevision = {
  projectId: "project",
  projectTitle: "Fixtures",
  fileId: "file",
  revisionId: "older",
  fileName: "Bracket.3mf",
  revision: 2,
};

function model(fetch: FetchApi): LibraryModel {
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    ingressPath: "/prefix",
    fetch,
  });
  runtime.setSession({ epoch: 1, access: { role: "member", profile: "maker", version: 2, printer_ids: null } });
  return { runtime, session: runtime.session, saved: chosen };
}

test("reads exact authorized bytes via the installed Projects path, never the current file", async () => {
  const path = "/prefix/api/projects/library/project/revisions/older/original";
  const source = model(async (url, init) => {
    expect(url).toBe(path);
    expect(init.method ?? "GET").toBe("GET");
    expect(init).toMatchObject({ credentials: "same-origin", redirect: "error" });
    return new Response("the bytes of the earlier save");
  });
  expect(libraryDownload(source)).toBe(path);
  const given = await readLibraryModel(source, new AbortController().signal);
  if (typeof given === "string") throw new Error(given);
  expect(await given.text()).toBe("the bytes of the earlier save");
});

test.each([401, 403, 404, 503])("Library refusal %s never becomes a model", async (status) => {
  const source = model(async () => new Response("possibly private content", { status }));
  const reader = new ModelReader(source.runtime.openWork);
  const opened = reader.open(chosen.fileName, source, () => {
    throw new Error("Unexpected reader");
  });
  expect(await opened.opened).toEqual({ status: status === 503 ? "library-unavailable" : "library-access" });
  reader.cancel();
});

test("an oversized response is refused before consuming the original", async () => {
  const source = model(async () => new Response("", { headers: { "content-length": String(512 * 1024 * 1024 + 1) } }));
  expect(await readLibraryModel(source, new AbortController().signal)).toBe("too-large");
});

test.each(["leave", "replace", "sign out"] as const)("can %s before Library answers", async (action) => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const delayed = Promise.withResolvers<Response>();
  const source = model(async (_, { signal }) => {
    started.resolve(signal);
    return delayed.promise;
  });
  const reader = new ModelReader(source.runtime.openWork);
  const opening = reader.open(chosen.fileName, source, () => {
    throw new Error("Looked at inaccessible bytes");
  });
  const signal = await started.promise;
  if (action === "leave") reader.leave();
  if (action === "replace")
    source.runtime.setSession({ epoch: 2, access: { role: "admin", profile: "other", version: 1 } });
  if (action === "sign out") source.runtime.openWork.end();
  delayed.resolve(new Response("late original"));
  expect(signal?.aborted).toBe(true);
  expect(await opening.opened).toEqual(action === "replace" ? { status: "library-access" } : undefined);
  reader.cancel();
});

test("a different profile cannot retry a captured revision request", async () => {
  const source = model(async () => {
    throw new Error("Unexpected request");
  });
  source.runtime.setSession(null);
  expect(libraryDownload(source)).toBeUndefined();
  expect(await readLibraryModel(source, new AbortController().signal)).toBe("library-access");
});

test("a worker that finishes after the verified profile changes never publishes the model", async () => {
  const sent = Promise.withResolvers<void>();
  const source = model(async () => new Response("pending worker input"));
  class DelayedWorker extends EventTarget {
    ended = false;
    postMessage() {
      sent.resolve();
    }
    terminate() {
      this.ended = true;
    }
  }
  const worker = new DelayedWorker();
  const reader = new ModelReader(source.runtime.openWork);
  const opening = reader.open(chosen.fileName, source, () => worker);
  await sent.promise;
  source.runtime.setSession({ epoch: 2, access: { role: "admin", profile: "other", version: 1 } });
  const data = {
    type: "opened",
    result: { status: "ready", format: "3mf", plates: [], warnings: 0 },
  } satisfies FromWorker;
  worker.dispatchEvent(new MessageEvent("message", { data }));
  expect(await opening.opened).toEqual({ status: "library-access" });
  expect(worker.ended).toBe(true);
  reader.cancel();
});
