import { digestOf } from "@prism3d/shared/cad/result";
import { isText, readShape } from "@prism3d/shared/cad/shape";
import accepted from "./accepted.json";

/** Only the exact offline projection may be interpreted. Unknown revisions stay opaque on round trip. */
export interface PrintSetup {
  readonly materialId: string;
  readonly snapshot: string | null;
}

// A complete three-preset projection is about 30 KiB. Bound the opaque copy before decoding it.
const MAX_SNAPSHOT = 128 * 1024;
const fingerprints = new Set(accepted);

export function isPrintSetup(value: unknown): value is PrintSetup {
  return readShape(value, {
    materialId: (id): id is string => isText(id) && /^[a-z0-9-]{1,64}$/.test(id),
    snapshot: (data): data is string | null => data === null || (isText(data) && data.length <= MAX_SNAPSHOT),
  }).ok;
}

interface Preset {
  readonly id: string;
  readonly revision: string;
  readonly sha256: string;
  readonly chain: readonly { readonly path: string; readonly sha256: string }[];
  readonly settings: Readonly<Record<string, unknown>>;
}

interface Match {
  readonly printerId: string;
  readonly nozzleMicrons: number;
  readonly materialId: string;
  readonly sha256: string;
}

type Bundle = readonly [string, string, Match, Preset, Preset, Preset];
const cache = new WeakMap<PrintSetup, Bundle>();

export function savedBase(setup: PrintSetup | undefined) {
  if (!setup?.snapshot) return;
  let bundle = cache.get(setup);
  if (!bundle) {
    if (!fingerprints.has(digestOf(new TextEncoder().encode(setup.snapshot)))) return;
    // The hash authenticates the entire serialized tuple, not a digest provided by the file.
    bundle = JSON.parse(setup.snapshot) as Bundle;
    cache.set(setup, bundle);
  }
  const [reference, manifestSha256, match, machine, filament, process] = bundle;
  if (match.materialId !== setup.materialId) return;
  return { reference, manifestSha256, match, machine, filament, process };
}
