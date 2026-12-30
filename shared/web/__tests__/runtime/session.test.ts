import { expect, test } from "bun:test";
import { BrowserRuntime, readAccess } from "../../src/runtime";
import { fixture, reader, record } from "./fixture";

const ingress = "/api/hassio_ingress/fixture";

test("the access adapter reads verified grants from the ingress-prefixed permission preview", async () => {
  const { signal } = new AbortController();
  expect(
    await readAccess(ingress, signal, {
      fetch: async (url, init) => {
        expect(url).toBe(`${ingress}/api/session/permissions`);
        expect(init).toEqual({ cache: "no-store", credentials: "same-origin", signal });
        return Response.json({ role: "user", profile: "user-id", version: 2, printer_ids: ["west", "east"] });
      },
    }),
  ).toEqual({ access: { role: "user", profile: "user-id", version: 2, printer_ids: ["east", "west"] } });
});

test.each(["", ingress])("signed out and forbidden are distinct at %s", async (prefix) => {
  const { signal } = new AbortController();
  for (const status of [401, 403] as const) {
    expect(await readAccess(prefix, signal, { fetch: async () => new Response(null, { status }) })).toEqual({
      status,
    });
  }
});

test("admin, unrestricted user and monitor-only grants stay distinct", async () => {
  const { signal } = new AbortController();
  const admin = { role: "admin", profile: "owner-id", version: 0 } as const;
  const user = { role: "user", profile: "user-id", version: 1, printer_ids: null } as const;
  for (const access of [admin, user, { ...user, printer_ids: [] }]) {
    expect(await readAccess("", signal, { fetch: async () => Response.json(access) })).toEqual({ access });
  }
});

test.each(["personal", "shared", "unrecognized"])("only a personal grant permits local storage (%s)", async (mode) => {
  const access = { role: "admin", profile: "maker", version: 1 } as const;
  const result = await readAccess("", new AbortController().signal, {
    fetch: async () => Response.json(access, { headers: { "X-Prism3D-Browser-Mode": mode } }),
  });
  expect(result).toEqual(mode === "personal" ? { access, remembered: true } : { access });
});

test("bad or unavailable access previews never grant access", async () => {
  const { signal } = new AbortController();
  for (const data of [
    null,
    { role: "guest" },
    { role: "member", profile: "m", version: 0, printer_ids: null },
    {},
    { role: "admin", profile: "" },
    { role: "admin", profile: "a", version: 0.5 },
    { role: "admin", profile: "a", version: 1, printer_ids: null },
    { role: "admin", profile: "a", version: -1 },
    { role: "user", profile: "m", version: 0 },
    { role: "user", profile: "m", version: 0, printer_ids: [1] },
    { role: "user", profile: "m", version: 0, printer_ids: [""] },
    { role: "user", profile: "m", version: 0, printer_ids: ["a", "a"] },
  ]) {
    expect(await readAccess("", signal, { fetch: async () => Response.json(data) })).toEqual({ status: 503 });
  }
  expect(await readAccess("", signal, { fetch: async () => new Response(null, { status: 502 }) })).toEqual({
    status: 503,
  });
  expect(
    await readAccess("", signal, {
      fetch: async () => {
        throw new TypeError("offline");
      },
    }),
  ).toEqual({ status: 503 });
});

test("an abandoned permission preview cannot publish a late success", async () => {
  const abort = new AbortController();
  const answer = Promise.withResolvers<Response>();
  const result = readAccess("", abort.signal, { fetch: () => answer.promise });
  abort.abort();
  answer.resolve(Response.json({ role: "admin", profile: "a", version: 0 }));
  await expect(result).rejects.toHaveProperty("name", "AbortError");
});

test("installed paths cannot route outside the owning app or the ingress prefix", async () => {
  for (const ingressPath of ["//foreign.test", "relative", "/a/../b", "/bad?query", "/bad\\path"]) {
    expect(() => new BrowserRuntime({ installed: [], ingressPath })).toThrow(TypeError);
  }
  const duplicate = { id: "inventory", apiBase: "/api/inventory" };
  expect(() => new BrowserRuntime({ installed: [duplicate, duplicate] })).toThrow(TypeError);

  const { runtime, http } = fixture({ ingressPath: ingress });
  for (const path of [
    "../machines",
    "%2e%2e/machines",
    "//other.test",
    "https://elsewhere.test",
    "/api/inventory/x",
    "x#y",
  ]) {
    const shown = reader(runtime, {
      ...record(path),
      read: async ({ request }) => (await request(path)).json(),
    });
    expect(await shown.until((value) => value.status === "failed")).toEqual({
      status: "failed",
      data: undefined,
      error: expect.any(TypeError),
    });
  }
  expect(http.seen).toHaveLength(0);
});
