import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { appHref } from "../app-path";
import { approval, type CatalogFailure, type SignedCatalog } from "./catalog";
import { compatible, type ExtensionManifest, type ExtensionPin, type ExtensionPolicy } from "./manifest";
import { type ExtensionJob, invoke, withinLimits } from "./worker";

export type { ExtensionJob, ExtensionManifest, ExtensionPin, ExtensionPolicy, SignedCatalog };

type Failure = CatalogFailure | "incompatible" | "permission" | "integrity" | "cancelled";
type Activation =
  | { readonly status: "blocked"; readonly reason: Failure }
  | {
      readonly status: "verified";
      readonly pin: ExtensionPin;
      readonly manifest: ExtensionManifest;
      readonly module: Blob;
      readonly data: ReadonlyMap<string, Blob>;
    };

async function readPackage(response: Response, size: number) {
  if (response.status !== 200 || !response.body) return null;
  const reader = response.body.getReader();
  const bytes = new Uint8Array(size);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return offset === size ? bytes : null;
      if (value.length > size - offset) return null;
      bytes.set(value, offset);
      offset += value.length;
    }
  } finally {
    await reader.cancel();
  }
}

function verify(bytes: Uint8Array<ArrayBuffer>, entry: ExtensionManifest) {
  let offset = 0;
  let module: Blob | null = null;
  const data = new Map<string, Blob>();
  for (const file of entry.artifacts) {
    const part = bytes.subarray(offset, offset + file.bytes);
    if (bytesToHex(sha256(part)) !== file.sha256) return null;
    if (file.role === "module") {
      if (!WebAssembly.validate(part)) return null;
      module = new Blob([part]);
    }
    if (file.role === "data") data.set(file.name, new Blob([part]));
    offset += file.bytes;
  }
  return module && { module, data };
}

function blocked(reason: Failure): Activation {
  return { status: "blocked", reason };
}

type Source = "release" | "cache";

async function load(pin: ExtensionPin, entry: ExtensionManifest, source: Source, signal?: AbortSignal) {
  // A session-specific ingress prefix must never be persisted in a cache key.
  const path = `/projects/assets/extensions/${pin.sha256}.bin`;
  const cache = await caches.open("prism3d.extensions.v1");
  const response =
    source === "cache"
      ? await cache.match(path)
      : await fetch(appHref(path), {
          mode: "same-origin",
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
          signal: signal ?? null,
        });
  if (!response?.ok) return "unavailable" as const;
  const bytes = await readPackage(
    response,
    entry.artifacts.reduce((size, file) => size + file.bytes, 0),
  );
  if (!bytes) return "integrity" as const;
  const artifacts = verify(bytes, entry);
  if (!artifacts) return "integrity" as const;
  if (source === "release") await cache.put(path, new Response(bytes));
  return artifacts;
}

function authorize(entry: ExtensionManifest, policy: ExtensionPolicy): Failure | null {
  if (!compatible(entry, policy)) return "incompatible";
  if (!entry.permissions.every((permission) => policy.permissions.includes(permission))) return "permission";
  return null;
}

/** Only the trusted release constructs a store. Neither pins nor fetched bytes choose a key or URL. */
export function bundledExtensions(publicKey: string, catalog: SignedCatalog) {
  const signed = { ...catalog };
  async function activate(
    selection: ExtensionPin,
    policy: ExtensionPolicy,
    source: Source,
    signal?: AbortSignal,
  ): Promise<Activation> {
    const pin = { ...selection };
    try {
      signal?.throwIfAborted();
      const approved = await approval(publicKey, signed, pin, source);
      if (typeof approved === "string") return blocked(approved);
      const { entry, confirm } = approved;
      const denied = authorize(entry, policy);
      if (denied) return blocked(denied);
      const artifacts = await load(pin, entry, source, signal);
      if (typeof artifacts === "string") return blocked(artifacts);
      const changed = (await confirm()) ?? authorize(entry, policy);
      if (changed) return blocked(changed);
      signal?.throwIfAborted();
      return { status: "verified", pin, manifest: entry, ...artifacts };
    } catch {
      return blocked(signal?.aborted ? "cancelled" : "unavailable");
    }
  }

  async function run(pin: ExtensionPin, policy: ExtensionPolicy, source: Source, request: ExtensionJob) {
    const lifetime = request.runtime.sessionSignal;
    if (!lifetime || request.access.aborted) return { status: "access-lost" } as const;
    if (!withinLimits(request)) return { status: "limit" } as const;
    // Snapshot only the selected view before activation can yield. Never detach the model's buffer.
    const job = { ...request, input: new Uint8Array(request.input) };
    const signal = AbortSignal.any([lifetime, job.access, job.cancel]);
    const result = await activate(pin, policy, source, signal);
    if (lifetime.aborted || job.access.aborted) return { status: "access-lost" } as const;
    if (job.cancel.aborted) return { status: "cancelled" } as const;
    if (result.status === "blocked") return result;
    return invoke(result.manifest, result.module, lifetime, job);
  }

  return Object.assign(activate, { run });
}
