import { afterEach, expect, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { createHash } from "node:crypto";
import type { CadPin } from "@prism3d/extensions/cad";
import { authorizedOperation } from "../authorized";
import { signedFixture } from "./fixture";
import { pointOperation } from "./point";

const restore: (() => void)[] = [];
function replace(target: object, key: string, value: unknown) {
  const prior = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  restore.push(() => (prior ? Object.defineProperty(target, key, prior) : Reflect.deleteProperty(target, key)));
}

afterEach(() => {
  while (restore.length) restore.pop()?.();
  localStorage.clear();
});

function setup(item = signedFixture(), get: () => void = () => undefined) {
  const lifetime = new AbortController();
  const context = new AbortController();
  const reads: string[] = [];
  replace(globalThis, "Blob", NativeBlob);
  replace(navigator, "locks", { request: (_key: string, _options: unknown, use: () => unknown) => use() });
  replace(globalThis, "caches", { open: async () => ({ put: async () => undefined }) });
  replace(globalThis, "fetch", async (url: URL) => {
    reads.push(url.pathname);
    get();
    return new Response(item.bytes.slice());
  });
  const host = {
    assetBase: "/fixture/",
    lifetime: lifetime.signal,
    grant: item.selection,
    qualified: item.selection,
    limits: { inputBytes: 3, outputBytes: 3, timeoutMs: 1000 },
  };
  const sources = [new Blob([Uint8Array.from(item.source)])];
  const operation = pointOperation(item.selection);
  function bind(qualified: CadPin | null = item.selection, accepts = operation.accepts) {
    return authorizedOperation(
      { catalog: item.catalog, publicKey: item.publicKey, host: { ...host, qualified }, source: "release" },
      { ...operation, accepts },
    )(context.signal);
  }
  return { bind, context, item, lifetime, reads, sources };
}

test("one approved point preserves original recipe bytes and names its complete output", async () => {
  const { bind, item, reads, sources } = setup();
  const runner = bind();
  const first = await runner.evaluate(item.json, sources);
  const second = await runner.evaluate(item.json, sources);
  if (!first.ok || !second.ok) throw new Error(`Fixture failed: ${JSON.stringify([first, second])}`);
  const recipeSha256 = createHash("sha256").update(item.json).digest("hex");
  expect(first.provenance).toMatchObject({ recipeSha256, recipe: item.recipe });
  expect(second.provenance.id).not.toBe(first.provenance.id);
  expect(first.outputs).toMatchObject([{ id: "named-output", bytes: 3, space: "design", units: "mm" }]);
  expect(await first.outputs[0]?.data.arrayBuffer()).toEqual(Uint8Array.from(item.source).buffer);
  expect(reads).toEqual([`/fixture/${item.selection.sha256}.bin`, `/fixture/${item.selection.sha256}.bin`]);
});

test("denied qualification, wrong pins and unsupported parameters never read package bytes", async () => {
  const { bind, item, reads, sources } = setup();
  expect(await bind(null).evaluate(item.json, sources)).toEqual({ ok: false, reason: "unavailable" });
  const wrong = JSON.stringify({ ...item.recipe, version: 2 });
  expect(await bind().evaluate(wrong, sources)).toEqual({ ok: false, reason: "unsupported" });
  const params = JSON.stringify({ ...item.recipe, parameters: { scale: 2 } });
  expect(await bind().evaluate(params, sources)).toEqual({ ok: false, reason: "unsupported" });
  expect(reads).toEqual([]);
});

test("an edited revision cannot adopt a result, even after worker validation", async () => {
  const { bind, context, item, sources } = setup();
  const runner = bind(item.selection, () => {
    context.abort();
    return true;
  });
  expect(await runner.evaluate(item.json, sources)).toEqual({ ok: false, reason: "stale" });
  expect(await runner.evaluate(item.json, sources)).toEqual({ ok: false, reason: "stale" });
});

test("access loss stops pending work and remains withdrawn", async () => {
  const entered = Promise.withResolvers<void>();
  const { bind, item, lifetime, sources } = setup(signedFixture("spin"), entered.resolve);
  const runner = bind();
  const result = runner.evaluate(item.json, sources);
  await entered.promise;
  lifetime.abort();
  expect(await result).toEqual({ ok: false, reason: "withdrawn" });
  expect(await runner.evaluate(item.json, sources)).toEqual({ ok: false, reason: "withdrawn" });
});

test("cancellation is retryable and not a change of engine or revision", async () => {
  const entered = Promise.withResolvers<void>();
  const { bind, item, sources } = setup(signedFixture(), entered.resolve);
  const runner = bind();
  const cancelled = runner.evaluate(item.json, sources);
  await entered.promise;
  runner.cancel();
  expect(await cancelled).toEqual({ ok: false, reason: "cancelled" });
  expect((await runner.evaluate(item.json, sources)).ok).toBe(true);
});

test("invalid output and excess bytes never return a partial point", async () => {
  const { bind, item, sources } = setup(signedFixture("short"));
  expect(await bind().evaluate(item.json, sources)).toEqual({ ok: false, reason: "limit" });
});

test("the app representation check can reject bytes that satisfy the worker envelope", async () => {
  const { bind, item, sources } = setup();
  expect(await bind(item.selection, () => false).evaluate(item.json, sources)).toEqual({
    ok: false,
    reason: "failed",
  });
});
