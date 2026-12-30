import { Blob as NativeBlob } from "node:buffer";
import { echoChannel } from "./echo-channel";
import { approve, type Fixture } from "./signed";

const restore: (() => void)[] = [];
function replace(target: object, key: string, value: unknown) {
  const original = Object.getOwnPropertyDescriptor(target, key);
  Object.defineProperty(target, key, { configurable: true, value });
  restore.push(() => {
    if (original) Object.defineProperty(target, key, original);
    else Reflect.deleteProperty(target, key);
  });
}

// Bun scopes hooks to the importing test file, but caches this helper across files.
export function restoreRegistry() {
  while (restore.length) restore.pop()?.();
  localStorage.clear();
}

export function registry(fixtures: readonly Fixture[]) {
  const { publicKey, approval } = approve(fixtures);
  const reads: string[] = [];
  localStorage.clear();
  // Happy DOM storage/delivery doubles. Verification, SDK, module worker and Wasm are real.
  replace(globalThis, "Blob", NativeBlob);
  replace(navigator, "locks", { request: (_key: string, _options: unknown, use: () => unknown) => use() });
  replace(globalThis, "caches", { open: async () => ({ put: async () => {} }) });
  replace(globalThis, "fetch", async (url: URL) => {
    reads.push(url.pathname);
    const item = fixtures.find(({ pin }) => url.pathname === `/fixture/${pin.sha256}.bin`);
    return item ? new Response(item.bytes.slice()) : new Response(null, { status: 404 });
  });
  return { channel: echoChannel(publicKey, approval), reads };
}
