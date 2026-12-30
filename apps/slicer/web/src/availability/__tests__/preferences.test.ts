import { expect, test } from "bun:test";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { type EngineChoices, watchBrowserEngines } from "../preferences";

const profile = "ab123456-1234-4567-8901-123456789abc";
const other = "cd123456-1234-4567-8901-123456789abc";
const nil = "00000000-0000-0000-0000-000000000000";
const revision = "ef123456-1234-4567-8901-123456789abc";
const next = "ed123456-1234-4567-8901-123456789abc";
const initial = { profile_scope: profile, revision: nil, enabled: [] };
const stored = { profile_scope: profile, revision, enabled: ["future.engine", "stock"] };
const session = { epoch: 1, access: { role: "user", profile, version: 1, printer_ids: [] } } as const;

function observe(runtime: BrowserRuntime) {
  let current: EngineChoices = { status: "loading" };
  const watch = watchBrowserEngines(runtime, (value) => {
    current = value;
  });
  return {
    ...watch,
    status: () => current.status,
    async ready(enabled: string[]) {
      await waitFor(() => {
        expect(current.status).toBe("ready");
        if (current.status === "ready") expect([...current.enabled]).toEqual(enabled);
      });
      if (current.status !== "ready") throw new Error("Missing browser preference");
      return current;
    },
  };
}

function setup(fetch: FetchApi) {
  const runtime = new BrowserRuntime({
    ingressPath: "/shop",
    installed: [{ id: "slicer", apiBase: "/api/slicer/" }],
    fetch,
  });
  runtime.setSession(session);
  return { runtime, settings: observe(runtime) };
}

test("Settings and the picker share the confirmed choice including engines missing on this device", async () => {
  const writes: unknown[] = [];
  let saved = stored;
  const { runtime, settings } = setup(async (url, init) => {
    if (url !== "/shop/api/slicer/browser-engines" || init.redirect !== "error" || init.cache !== "no-store")
      return new Response(null, { status: 404 });
    if (init.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      saved = { ...stored, revision: next, enabled: ["future.engine"] };
    }
    return Response.json(saved);
  });
  const picker = observe(runtime);
  try {
    const before = await settings.ready(stored.enabled);
    const previous = await picker.ready(stored.enabled);
    expect(previous.availability()?.enabled).toEqual(new Set(stored.enabled));
    expect(await before.setEnabled("stock", false)).toBe("saved");
    expect(writes).toEqual([{ ...stored, enabled: ["future.engine"] }]);
    await picker.ready(["future.engine"]);
    expect(previous.availability()).toBeUndefined();
    await settings.ready(["future.engine"]);
  } finally {
    settings.unsubscribe();
    picker.unsubscribe();
  }
});

test("a stale revision drops the draft and waits for another device's choice before retrying", async () => {
  const writes: unknown[] = [];
  const refresh = Promise.withResolvers<Response>();
  const { settings } = setup(async (_, init) => {
    if (init.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ code: "stale_preference" }, { status: 412 });
    }
    return writes.length ? refresh.promise : Response.json(initial);
  });
  try {
    const choices = await settings.ready([]);
    expect(await choices.setEnabled("fork", true)).toBe("stale");
    expect(settings.status()).toBe("loading");
    refresh.resolve(Response.json(stored));
    await settings.ready(stored.enabled);
    expect(writes).toEqual([{ ...initial, enabled: ["fork"] }]);
  } finally {
    settings.unsubscribe();
  }
});

test("a previous session's switch cannot write under a replacement profile", async () => {
  const writes: unknown[] = [];
  const { runtime, settings } = setup(async (_, init) => {
    if (init.method === "PUT") writes.push(init.body);
    return Response.json(writes.length ? stored : initial);
  });
  try {
    const choices = await settings.ready([]);
    runtime.setSession({ epoch: 2, access: { ...session.access, profile: other } });
    expect(choices.availability()).toBeUndefined();
    expect(await choices.setEnabled("one", true)).toBe("stale");
    await waitFor(() => expect(settings.status()).toBe("unavailable"));
    expect(writes).toEqual([]);
  } finally {
    settings.unsubscribe();
  }
});

test("retrying an unchanged read retires the previous controls even when the revision is identical", async () => {
  const writes: unknown[] = [];
  const { settings } = setup(async (_, init) => {
    if (init.method === "PUT") writes.push(init.body);
    return Response.json(stored);
  });
  try {
    const first = await settings.ready(stored.enabled);
    settings.retry();
    await settings.ready(stored.enabled);
    expect(await first.setEnabled("stock", false)).toBe("stale");
    expect(writes).toEqual([]);
  } finally {
    settings.unsubscribe();
  }
});

test("losing access while saving discards the late receipt", async () => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  const { runtime, settings } = setup(async (_, init) => {
    if (init.method !== "PUT") return Response.json(initial);
    started.resolve();
    return reply.promise;
  });
  try {
    const choices = await settings.ready([]);
    const pending = choices.setEnabled("stock", true);
    await started.promise;
    runtime.setSession(null);
    reply.resolve(Response.json({ ...stored, enabled: ["stock"] }));
    expect(await pending).toBe("stale");
    expect(settings.status()).toBe("unavailable");
  } finally {
    settings.unsubscribe();
  }
});

test("a full set keeps all IDs on a refused addition, but still allows disabling one", async () => {
  const full = Array.from({ length: 64 }, (_, i) => `e${100 + i}`);
  const writes: unknown[] = [];
  const { settings } = setup(async (_, init) => {
    if (init.method === "PUT") writes.push(JSON.parse(String(init.body)));
    return Response.json(
      writes.length ? { ...stored, revision: next, enabled: full.slice(1) } : { ...stored, enabled: full },
    );
  });
  try {
    const choices = await settings.ready(full);
    expect(await choices.setEnabled("extra", true)).toBe("invalid");
    expect(await choices.setEnabled("invalid id", false)).toBe("invalid");
    expect(await choices.setEnabled("e100", false)).toBe("saved");
    expect(writes).toEqual([{ ...stored, enabled: full.slice(1) }]);
    await settings.ready(full.slice(1));
    expect(await choices.setEnabled("e101", false)).toBe("stale");
  } finally {
    settings.unsubscribe();
  }
});

test.each([
  ["lost reply", () => Promise.reject(new Error("offline"))],
  ["wrong profile", () => Response.json({ ...stored, profile_scope: other, revision: next })],
  ["unchanged revision", () => Response.json({ ...stored, enabled: [] })],
  ["reset revision", () => Response.json(initial)],
  ["substituted ID", () => Response.json({ ...stored, revision: next, enabled: ["fork"] })],
  ["missing ID", () => Response.json({ ...stored, revision: next, enabled: [] })],
] as const)("a %s after saving requires fresh authoritative data, not the draft", async (_, fail) => {
  let sent = false;
  const { settings } = setup(async (_, init) => {
    if (init.method === "PUT") {
      sent = true;
      return fail();
    }
    return Response.json(sent ? { ...stored, revision: next, enabled: ["third"] } : stored);
  });
  try {
    const choices = await settings.ready(stored.enabled);
    expect(await choices.setEnabled("stock", false)).toBe("unavailable");
    await settings.ready(["third"]);
  } finally {
    settings.unsubscribe();
  }
});

test.each([
  ["unavailable storage", () => new Response(null, { status: 503 })],
  ["malformed JSON", () => new Response("{")],
  ["a foreign profile", () => Response.json({ ...stored, profile_scope: other })],
  ["an invalid revision", () => Response.json({ ...stored, revision: "draft" })],
  ["a nonempty initial set", () => Response.json({ ...stored, revision: nil })],
  ["duplicate IDs", () => Response.json({ ...stored, enabled: ["one", "one"] })],
  ["unsorted IDs", () => Response.json({ ...stored, enabled: ["two", "one"] })],
  ["an invalid ID", () => Response.json({ ...stored, enabled: ["_private"] })],
  ["an oversized ID", () => Response.json({ ...stored, enabled: ["a".repeat(129)] })],
  ["an invalid set", () => Response.json({ ...stored, enabled: "all" })],
  ["too many IDs", () => Response.json({ ...stored, enabled: Array.from({ length: 65 }, (_, i) => `a${100 + i}`) })],
] as const)("%s is not an empty preference and a new read can recover", async (_, fail) => {
  let available = false;
  const { settings } = setup(async () => (available ? Response.json(initial) : fail()));
  try {
    await waitFor(() => expect(settings.status()).toBe("unavailable"));
    available = true;
    settings.retry();
    await settings.ready([]);
  } finally {
    settings.unsubscribe();
  }
});
