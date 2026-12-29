import { afterEach, beforeEach, expect, test } from "bun:test";
import { bundledExtensions, type ExtensionJob } from "../../src/extensions/store";
import { BrowserRuntime } from "../../src/runtime/runtime";
import { bundle, palette, pinFor, registry, slicing } from "./fixtures";
import { serial } from "./modules";

const engine = bundle();
const other = bundle(palette);
const { pin, manifest } = engine;
const { publicKey, signed } = registry();
const catalog = signed([manifest, other.manifest]);
const activate = bundledExtensions(publicKey, catalog);
const path = (digest: string) => `/projects/assets/extensions/${digest}.bin`;
const cached = new Map<string, Uint8Array>();
const release = new Map<string, Uint8Array>();
const blocked = <T extends string>(reason: T) => ({ status: "blocked", reason }) as const;
const restore: (() => void)[] = [];

function replace(target: object, name: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { value, configurable: true });
  restore.push(() => {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  });
}

beforeEach(() => {
  localStorage.clear();
  cached.clear();
  release.clear();
  for (const item of [engine, other]) release.set(path(item.pin.sha256), item.bytes);
  replace(navigator, "locks", { request: (_key: string, callback: () => unknown) => callback() });
  replace(globalThis, "fetch", async (url: string) => {
    const bytes = release.get(url);
    return bytes ? new Response(bytes.slice()) : new Response(null, { status: 404 });
  });
  replace(globalThis, "caches", {
    open: async () => ({
      match: async (url: string) => {
        const bytes = cached.get(url);
        return bytes && new Response(bytes.slice());
      },
      put: async (url: string, response: Response) => cached.set(url, new Uint8Array(await response.arrayBuffer())),
    }),
  });
});

afterEach(() => {
  while (restore.length) restore.pop()?.();
  localStorage.clear();
});

test("both contracts get only their own verified WASM and data, including offline", async () => {
  for (const [item, policy] of [
    [engine, slicing],
    [other, palette],
  ] as const) {
    const installed = await activate(item.pin, policy, "release");
    expect(installed.status).toBe("verified");
    release.delete(path(item.pin.sha256));
    const result = await activate(item.pin, policy, "cache");
    if (result.status !== "verified") throw new Error(result.reason);
    expect(result.pin).toEqual(item.pin);
    expect(result.manifest).toEqual(item.manifest);
    expect([...new Uint8Array(await result.module.arrayBuffer())]).toEqual([0, 97, 115, 109, 1, 0, 0, 0]);
    expect([...result.data.keys()]).toEqual(["description.json"]);
    expect(await result.data.get("description.json")?.text()).toEqual(JSON.stringify({ kind: policy.kind }));
  }
});

test("untrusted keys and altered signed metadata cannot authorize even cached bytes", async () => {
  await activate(pin, slicing, "release");
  const altered = { ...catalog, payload: signed([{ ...manifest, permissions: [] }]).payload };
  for (const store of [
    bundledExtensions(registry().publicKey, catalog),
    bundledExtensions(publicKey, altered),
    bundledExtensions(publicKey, { ...catalog, signature: "not-hex" }),
  ]) {
    expect(await store(pin, slicing, "cache")).toEqual(blocked("catalog"));
  }
});

test("unknown schema and additional catalog requirements fail closed", async () => {
  for (const change of [{ schema: 2 }, { key: publicKey }, { revoked: [{}] }]) {
    const store = bundledExtensions(publicKey, signed([manifest], change));
    expect(await store(pin, slicing, "release")).toEqual(blocked("catalog"));
  }
});

test("an unavailable version or different digest never selects a substitute", async () => {
  expect(await activate({ ...pin, version: "2" }, slicing, "release")).toEqual(blocked("missing"));
  expect(await activate({ ...pin, sha256: other.pin.sha256 }, slicing, "release")).toEqual(blocked("pin"));
  cached.set(path(pin.sha256), engine.bytes);
  expect(await activate(pin, slicing, "cache")).toEqual(blocked("unavailable"));
});

test("a later catalog cannot republish the same version with different requirements", async () => {
  await activate(pin, slicing, "release");
  const changed = { ...manifest, permissions: [] };
  const store = bundledExtensions(publicKey, signed([changed], { sequence: 2 }));
  expect(await store(pinFor(changed), slicing, "release")).toEqual(blocked("pin"));
});

test("a withdrawn version stays withdrawn across cached, older and newer releases", async () => {
  await activate(pin, slicing, "release");
  const revoked = [{ id: pin.id, version: pin.version }];
  const refresh = bundledExtensions(publicKey, signed([other.manifest], { sequence: 2, revoked }));
  expect((await refresh(other.pin, palette, "release")).status).toBe("verified");
  expect(await refresh(pin, slicing, "cache")).toEqual(blocked("revoked"));
  expect(await activate(pin, slicing, "cache")).toEqual(blocked("stale"));
  for (const sequence of [2, 3]) {
    const restored = bundledExtensions(publicKey, signed([manifest], { sequence }));
    expect(await restored(pin, slicing, "release")).toEqual(blocked(sequence === 2 ? "stale" : "revoked"));
  }
});

test("expired approval cannot activate a previously verified pin offline", async () => {
  await activate(pin, slicing, "release");
  const expired = bundledExtensions(publicKey, signed([manifest], { sequence: 2, expiresAt: 1 }));
  expect(await expired(pin, slicing, "cache")).toEqual(blocked("expired"));
});

test("kind, host, runtime, protocol and current permissions gate every reuse", async () => {
  await activate(pin, slicing, "release");
  for (const policy of [palette, { ...slicing, protocol: 3 }, { ...slicing, runtime: "another" }]) {
    expect(await activate(pin, policy, "cache")).toEqual(blocked("incompatible"));
  }
  expect(await activate(pin, { ...slicing, permissions: ["input"] }, "cache")).toEqual(blocked("permission"));
  const newer = { ...manifest, version: "2", host: { min: 2, max: 3 } };
  const store = bundledExtensions(publicKey, signed([newer], { sequence: 2 }));
  expect(await store(pinFor(newer), slicing, "release")).toEqual(blocked("incompatible"));
});

const files = manifest.artifacts;
const invalid = [
  { publisher: "unknown" },
  { serverPlugin: true },
  { permissions: ["network"] },
  { permissions: ["output", "output"] },
  { protocol: { min: 2, max: 1 } },
  { artifacts: [...files, files[0]] },
  { artifacts: [...files, { ...files[1], name: "glue.js" }] },
  { artifacts: [...files, { ...files[1], name: "../input.json" }] },
  { artifacts: [...files, { ...files[1], role: "script" }] },
  { artifacts: [...files, { ...files[1], name: "big.bin", bytes: 2 ** 30 }] },
  ...["source", "module", "license", "notices"].map((role) => ({
    artifacts: files.filter((file) => file.role !== role),
  })),
];
for (const [index, change] of invalid.entries()) {
  test(`refuse unsupported or incomplete signed manifest ${index} without disabling a sibling`, async () => {
    const bad = { ...manifest, ...change };
    const store = bundledExtensions(publicKey, signed([bad, other.manifest]));
    expect(await store(pinFor(bad), slicing, "release")).toEqual(blocked("manifest"));
    expect((await store(other.pin, palette, "release")).status).toBe("verified");
  });
}

test("even approved bytes must be a WebAssembly module", async () => {
  const script = bundle(slicing, new TextEncoder().encode("alert(1)"));
  release.set(path(script.pin.sha256), script.bytes);
  const store = bundledExtensions(publicKey, signed([script.manifest]));
  expect(await store(script.pin, slicing, "release")).toEqual(blocked("integrity"));
});

test("every artifact is checked again on cache hits; reinstall restores a corrupt entry", async () => {
  let offset = 0;
  for (const file of files) {
    const result = await activate(pin, slicing, "release");
    expect(result.status).toBe("verified");
    const damaged = engine.bytes.slice();
    damaged[offset] = 255;
    cached.set(path(pin.sha256), damaged);
    expect(await activate(pin, slicing, "cache")).toEqual(blocked("integrity"));
    offset += file.bytes;
  }
});

test("missing, interrupted or overlong delivery cannot replace a complete offline pin", async () => {
  await activate(pin, slicing, "release");
  release.clear();
  expect(await activate(pin, slicing, "release")).toEqual(blocked("unavailable"));
  for (const bytes of [engine.bytes.slice(0, -1), new Uint8Array([...engine.bytes, 0])]) {
    release.set(path(pin.sha256), bytes);
    expect(await activate(pin, slicing, "release")).toEqual(blocked("integrity"));
  }
  expect((await activate(pin, slicing, "cache")).status).toBe("verified");
});

test("a revocation observed during delivery wins over the in-flight approval", async () => {
  const revoked = [{ id: pin.id, version: pin.version }];
  const next = bundledExtensions(publicKey, signed([], { sequence: 2, revoked }));
  replace(globalThis, "fetch", async () => {
    await next(pin, slicing, "cache");
    return new Response(engine.bytes);
  });
  expect(await activate(pin, slicing, "release")).toEqual(blocked("stale"));
});

test("aborted activation and unavailable storage release no module", async () => {
  expect(await activate(pin, slicing, "release", AbortSignal.abort())).toEqual(blocked("cancelled"));
  replace(globalThis, "caches", undefined);
  expect(await activate(pin, slicing, "cache")).toEqual(blocked("unavailable"));
});

function job(): ExtensionJob {
  const runtime = new BrowserRuntime({ installed: [] });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "fixture", version: 1 } });
  return {
    runtime,
    input: new Uint8Array([9, 3, 7, 6]).subarray(1, 3),
    timeoutMs: 5000,
    access: new AbortController().signal,
    cancel: new AbortController().signal,
  };
}

function installed(policy = slicing) {
  const item = bundle(policy, serial());
  release.set(path(item.pin.sha256), item.bytes);
  const store = bundledExtensions(publicKey, signed([item.manifest]));
  return (work: ExtensionJob) => store.run(item.pin, policy, "release", work);
}

test("a job requires a live session and fresh package approval, not a previous successful activation", async () => {
  const work = job();
  const run = installed();
  expect(await run({ ...work, cancel: AbortSignal.abort() })).toEqual({ status: "cancelled" });
  expect(await run({ ...work, access: AbortSignal.abort() })).toEqual({ status: "access-lost" });
  expect(await run({ ...work, input: new Uint8Array(32769) })).toEqual({ status: "limit" });
  expect(await run({ ...work, timeoutMs: 5001 })).toEqual({ status: "limit" });
  release.clear();
  expect(await run(work)).toEqual(blocked("unavailable"));
  work.runtime.setSession(null);
  expect(await run(work)).toEqual({ status: "access-lost" });
});

test("a signed request without output permission cannot use the serial adapter", async () => {
  const run = installed({ ...palette, permissions: ["input"] });
  expect(await run(job())).toEqual({ status: "refused" });
});

test("logout during verification prevents dispatch", async () => {
  const work = job();
  const result = installed()(work);
  work.runtime.setSession(null);
  expect(await result).toEqual({ status: "access-lost" });
});

function mailbox() {
  const started = Promise.withResolvers<{ worker: Inbox; id: string; input: ArrayBuffer }>();
  const stopped = Promise.withResolvers<void>();
  class Inbox extends EventTarget {
    postMessage({ id, input }: { id: string; input: ArrayBuffer }) {
      started.resolve({ worker: this, id, input });
    }
    terminate() {
      stopped.resolve();
    }
    answer(data: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
  }
  replace(globalThis, "Worker", Inbox);
  return { started: started.promise, stopped: stopped.promise };
}

test("a job transfers only the selected bytes and rejects a forged result", async () => {
  const box = mailbox();
  const work = job();
  const result = installed()(work);
  work.input.fill(0);
  const { worker, id, input } = await box.started;
  expect([...new Uint8Array(input)]).toEqual([3, 7]);
  expect(input).not.toBe(work.input.buffer);
  worker.answer({ id: "wrong", status: "complete", output: input });
  await box.stopped;
  worker.answer({ id, status: "complete", output: input });
  expect(await result).toEqual({ status: "invalid" });
});

for (const stop of ["cancel", "access", "logout", "permission", "error", "messageerror"] as const) {
  test(`${stop} terminates the worker and discards late output`, async () => {
    const work = job();
    const cancel = new AbortController();
    const access = new AbortController();
    const box = mailbox();
    const result = installed()({ ...work, cancel: cancel.signal, access: access.signal });
    const { worker, id, input } = await box.started;
    if (stop === "logout") work.runtime.setSession(null);
    if (stop === "permission") {
      work.runtime.setSession({ epoch: 1, access: { role: "user", profile: "fixture", version: 2, printer_ids: [] } });
    }
    if (stop === "cancel") cancel.abort();
    if (stop === "access") access.abort();
    if (stop === "error" || stop === "messageerror") worker.dispatchEvent(new Event(stop));
    await box.stopped;
    worker.answer({ id, status: "complete", output: input });
    const failure = stop === "error" || stop === "messageerror" ? "failed" : "access-lost";
    expect(await result).toEqual({ status: stop === "cancel" ? "cancelled" : failure });
  });
}

test("a startup or transfer failure releases no output", async () => {
  const run = installed();
  replace(globalThis, "Worker", undefined);
  expect(await run(job())).toEqual({ status: "failed" });
  class Broken extends EventTarget {
    postMessage() {
      throw new Error("Transfer failed");
    }
    terminate() {}
  }
  replace(globalThis, "Worker", Broken);
  expect(await run(job())).toEqual({ status: "failed" });
});
