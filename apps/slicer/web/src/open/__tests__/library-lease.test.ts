import { expect, spyOn, test } from "bun:test";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { takeSaveLease } from "../library-lease";

const exact = { projectId: "fixture-project", fileId: "fixture-file", revisionId: "older-revision" };
const endpoint = "/prefix/api/projects/library/fixture-project/files/fixture-file/lock/";

function host(fetch: FetchApi) {
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    ingressPath: "/prefix",
    fetch,
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: null } });
  return runtime;
}

test("a held file lease is released once even if both the model and the save end", async () => {
  const methods: string[] = [];
  const release = Promise.withResolvers<string>();
  const runtime = host(async (url, init) => {
    if (init.method) methods.push(init.method);
    if (init.method === "DELETE") release.resolve(url);
    return new Response(null, { status: 204 });
  });
  const close = new AbortController();
  const lease = await takeSaveLease(runtime, exact, close.signal);
  if (lease.status !== "held") throw new Error(JSON.stringify(lease));
  close.abort();
  lease.release();
  expect(await release.promise).toBe(`${endpoint}${lease.id}`);
  expect(methods).toEqual(["PUT", "DELETE"]);
});

test("a conflict never gives the uploader a lease session", async () => {
  const runtime = host(async (url) => {
    expect(url.startsWith(endpoint)).toBe(true);
    return new Response(null, { status: 409 });
  });
  expect(await takeSaveLease(runtime, exact, new AbortController().signal)).toEqual({ status: "locked" });
});

test("a lease granted after closing is released without handing it to the save", async () => {
  const close = new AbortController();
  const released = Promise.withResolvers<void>();
  const runtime = host(async (_, init) => {
    if (init.method === "PUT") close.abort();
    if (init.method === "DELETE") released.resolve();
    return new Response(null, { status: 204 });
  });
  expect(await takeSaveLease(runtime, exact, close.signal)).toEqual({ status: "unavailable" });
  await released.promise;
});

test("a tab going away leaves its exact lease with a keepalive request", async () => {
  const unload = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  const runtime = host(async () => new Response(null, { status: 204 }));
  try {
    const lease = await takeSaveLease(runtime, exact, new AbortController().signal);
    if (lease.status !== "held") throw new Error("No file lease");
    lease.release(true);
    expect(unload).toHaveBeenCalledWith(`${endpoint}${lease.id}`, {
      method: "DELETE",
      keepalive: true,
      credentials: "same-origin",
    });
    runtime.setSession(null);
    expect(await lease.renew()).toBe("unavailable");
  } finally {
    unload.mockRestore();
  }
});
