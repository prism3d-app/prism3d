import { expect, test } from "bun:test";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { readSaved } from "../saved-design";

const saved = {
  projectId: "p1",
  projectTitle: "Weather station",
  fileId: "f1",
  revisionId: "r3",
  revision: 3,
  fileName: "Case.cad",
};
const session = { epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: null } } as const;

function library(fetch: FetchApi) {
  const runtime = new BrowserRuntime({ installed: [{ id: "projects", apiBase: "/api/projects/" }], fetch });
  runtime.setSession(session);
  return runtime;
}

test("the exact revision is read once", async () => {
  const asked: string[] = [];
  const runtime = library(async (url) => {
    asked.push(url);
    return new Response("design");
  });
  const file = await readSaved(runtime, saved);
  expect(file instanceof Blob && (await file.text())).toBe("design");
  expect(asked).toEqual(["/api/projects/library/p1/revisions/r3/original"]);
});

test.each([
  [401, "missing"],
  [404, "missing"],
  [403, "missing"],
  [503, "unavailable"],
] as const)("Library answering %d means the design is %s", async (status, reason) => {
  expect(
    await readSaved(
      library(async () => new Response(null, { status })),
      saved,
    ),
  ).toBe(reason);
});

test("a connection that fails means the design is unavailable, as does a release without Projects", async () => {
  const offline = library(() => Promise.reject(new TypeError("Offline")));
  expect(await readSaved(offline, saved)).toBe("unavailable");
  expect(await readSaved(new BrowserRuntime({ installed: [] }), saved)).toBe("unavailable");
});

test("a signed-out Library read fails without fetching the design", async () => {
  const urls: string[] = [];
  const runtime = library(async (url) => {
    urls.push(url);
    return new Response("design");
  });
  runtime.setSession(null);
  expect(await readSaved(runtime, saved)).toBe("unavailable");
  expect(urls).toEqual([]);
});

test("a check of access that fails for a moment only makes it start again", async () => {
  const first = Promise.withResolvers<Response>();
  const answers = [first.promise, Promise.resolve(new Response("design"))];
  const runtime = library(() => answers.shift() ?? Promise.reject(new Error("Asked too often")));
  const reading = readSaved(runtime, saved);
  runtime.setSession(null);
  first.resolve(new Response("before the check"));
  runtime.setSession(session);
  const file = await reading;
  expect(file instanceof Blob && (await file.text())).toBe("design");
});
