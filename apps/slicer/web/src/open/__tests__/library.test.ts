import { expect, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { TOOLPATH_BYTES } from "../../toolpath/format";
import { parseToolpath } from "../../toolpath/parse";
import { type LibraryModel, libraryDownload, readLibraryModel } from "../library";
import { ModelReader } from "../model-reader";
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
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 2, printer_ids: null } });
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
    result: { status: "ready", format: "3mf", plates: [], warnings: 0, notes: 0 },
  } satisfies FromWorker;
  worker.dispatchEvent(new MessageEvent("message", { data }));
  expect(await opening.opened).toEqual({ status: "library-access" });
  expect(worker.ended).toBe(true);
  reader.cancel();
});

const toolpath = { ...chosen, fileName: "Frame.gcode" };
const pathText = "G90\nM83\nG0 X10 Y20 Z1\nG1 X30 E1\n";

test.each([undefined, "12"])("bounds streamed G-code even when the declared length is %s", async (length) => {
  let cancelled = false;
  const source = model(async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(12));
        controller.enqueue(new Uint8Array(TOOLPATH_BYTES));
      },
      cancel() {
        cancelled = true;
      },
    });
    return new Response(stream, length ? { headers: { "content-length": length } } : {});
  });
  expect(await readLibraryModel({ ...source, saved: toolpath }, new AbortController().signal)).toBe("toolpath-large");
  expect(cancelled).toBe(true);
});

test("refuses a declared oversized toolpath, and distinguishes it from an empty response", async () => {
  const oversized = {
    ...model(async () => new Response("contents", { headers: { "content-length": String(TOOLPATH_BYTES + 1) } })),
    saved: toolpath,
  };
  const empty = { ...model(async () => new Response(null, { status: 204 })), saved: toolpath };
  const signal = new AbortController().signal;
  expect(await readLibraryModel(oversized, signal)).toBe("toolpath-large");
  const result = await readLibraryModel(empty, signal);
  expect(typeof result === "string" ? result : result.size).toBe(0);
});

test.each(["cancel", "replace", "success"] as const)(
  "a dedicated preview parser can settle only its own preview: %s",
  async (action) => {
    const sent = Promise.withResolvers<Blob>();
    const source = model(async () => new Response(pathText));
    class DelayedWorker extends EventTarget {
      ended = false;
      postMessage(value: unknown) {
        if (!(value instanceof Blob)) throw new Error("Expected bytes only");
        sent.resolve(value);
      }
      terminate() {
        this.ended = true;
      }
    }
    const worker = new DelayedWorker();
    const reader = new ModelReader(source.runtime.openWork);
    const opening = reader.open(toolpath.fileName, { ...source, saved: toolpath }, () => worker);
    expect(await (await sent.promise).text()).toBe(pathText);
    if (action === "cancel") reader.cancel();
    if (action === "replace")
      source.runtime.setSession({ epoch: 2, access: { role: "admin", profile: "other", version: 1 } });
    worker.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(pathText)) }));
    const shown = await opening.opened;
    expect(shown?.status).toBe(action === "success" ? "toolpath" : action === "replace" ? "library-access" : undefined);
    expect(worker.ended).toBe(true);
    if (action === "success") {
      reader.leave();
      expect(reader.current).toBe(opening);
      expect(opening.state).toBe("open");
    }
    reader.cancel();
  },
);
