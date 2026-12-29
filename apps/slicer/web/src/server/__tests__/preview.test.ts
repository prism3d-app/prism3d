import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { stockU1 } from "../../toolpath/__tests__/stock-u1";
import { parseToolpath } from "../../toolpath/parse";
import { ServerPreview } from "../preview";
import type { Job, Profile } from "../wire";

const path = "G90\nM83\nG0 X0 Y0 Z0.2\n;TYPE:Outer wall\nG1 X12 E1\n";
const address = { id: "job", plate: "plate" };
const offer: Profile = {
  server: "orca_slicer",
  version: `2.5.5+${"a".repeat(64)}`,
  preview: "orca_u1_deposition",
  target: { maker: "other", model: "Snapmaker U1", nozzle_microns: 400 },
  settings: {
    slicer: "orca_slicer",
    profiles: { printer: "Snapmaker U1 (0.4 nozzle)", process: "Standard", filaments: ["PLA"], overrides: {} },
  },
};
const { Worker: original } = globalThis;

afterEach(() => Object.assign(globalThis, { Worker: original }));

function scoped(fetch: FetchApi) {
  const runtime = new BrowserRuntime({ installed: [{ id: "slicer", apiBase: "/api/slicer/" }], fetch });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  return new ServerPreview(runtime, () => undefined);
}

function result(bytes: string, version = offer.version): Job {
  return {
    id: address.id,
    attempt: "attempt",
    server: "orca_slicer",
    version,
    state: {
      status: "sliced",
      result: {
        format: "gcode",
        size: Buffer.byteLength(bytes),
        checksum: [...createHash("sha256").update(bytes).digest()],
        messages: [],
      },
    },
  };
}

function worker(accept: (worker: EventTarget, message: unknown) => void) {
  const stopped = Promise.withResolvers<void>();
  class Reader extends EventTarget {
    postMessage(message: unknown) {
      accept(this, message);
    }
    terminate() {
      stopped.resolve();
    }
  }
  Object.assign(globalThis, { Worker: Reader });
  return stopped.promise;
}

test("the verified stock result opens the model-only projection worker", async () => {
  const stopped = worker((view, message) => {
    expect(message).toMatchObject({ kind: "server-orca-u1", file: expect.any(Blob) });
    view.dispatchEvent(new MessageEvent("message", { data: parseToolpath(new TextEncoder().encode(path)) }));
  });
  const preview = scoped(async (url) => {
    expect(url).toBe("/api/slicer/jobs/job/plate/download");
    return new Response(stockU1);
  });
  await preview.open(address, result(stockU1), offer);
  await stopped;
  expect(preview.result).toMatchObject({ status: "toolpath", path: { heights: new Float64Array([0.2]) } });
});

test("a different build is decoded without the stock profile's special projection", async () => {
  const stopped = worker((view, message) => {
    expect(message).toBeInstanceOf(Blob);
    view.dispatchEvent(new MessageEvent("message", { data: { status: "toolpath-unsupported" } }));
  });
  const preview = scoped(async () => new Response(stockU1));
  await preview.open(address, result(stockU1, "different+build"), offer);
  await stopped;
  expect(preview.result).toEqual({ status: "toolpath-unsupported" });
});

test.each([
  ["missing", () => new Response(null, { status: 404 }), "failed"],
  ["short", () => new Response(path.slice(1)), "failed"],
  ["different bytes of the expected length", () => new Response(path.replace("X12", "X14")), "failed"],
  [
    "oversized",
    () => new Response(path, { headers: { "content-length": String(17 * 1024 * 1024) } }),
    "toolpath-large",
  ],
] as const)("a %s toolpath never reaches the preview worker", async (_, response, status) => {
  let workers = 0;
  Object.assign(globalThis, {
    Worker: class {
      constructor() {
        workers++;
      }
    },
  });
  const preview = scoped(async () => response());
  await preview.open(address, result(path), offer);
  expect(preview.result).toEqual({ status });
  expect(workers).toBe(0);
});

test("closing a preview during a download aborts it and ignores the late result", async () => {
  const response = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  const preview = scoped(async (_, init) => {
    signal = init.signal;
    return response.promise;
  });
  const opened = preview.open(address, result(path), offer);
  await waitFor(() => expect(signal?.aborted).toBe(false));
  preview.close();
  await waitFor(() => expect(signal?.aborted).toBe(true));
  response.resolve(new Response(path));
  await opened;
  expect(preview.result).toBeUndefined();
});

test("closing an opening preview terminates its worker", async () => {
  const waiting = Promise.withResolvers<void>();
  const stopped = worker(() => waiting.resolve());
  const preview = scoped(async () => new Response(path));
  const opened = preview.open(address, result(path), offer);
  await waiting.promise;
  preview.close();
  await Promise.all([opened, stopped]);
  expect(preview.result).toBeUndefined();
});

test("a worker that cannot start refuses the preview without rejecting the slice result", async () => {
  Object.assign(globalThis, {
    Worker: class {
      constructor() {
        throw new Error("No worker");
      }
    },
  });
  const preview = scoped(async () => new Response(path));
  await preview.open(address, result(path), offer);
  expect(preview.result).toEqual({ status: "failed" });
});
