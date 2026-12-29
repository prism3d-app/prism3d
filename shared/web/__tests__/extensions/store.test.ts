import { afterEach, beforeEach, expect, test } from "bun:test";
import { bundledExtensions } from "../../src/extensions/store";
import { bundle, palette, pinFor, registry, slicing } from "./fixtures";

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
