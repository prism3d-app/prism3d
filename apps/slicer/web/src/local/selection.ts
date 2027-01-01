import type { SlicePin } from "@prism3d/extensions/slicer";
import type { ResolvedSelection } from "@prism3d/slicer-sdk/protocol";

async function digest(value: unknown) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Compare SDK-normalized build and target fields, not just the distribution name, before carrying edits.
export function nativeContext({ protocol, distribution, build, target, format, profiles }: ResolvedSelection) {
  return JSON.stringify([protocol, distribution, build, target, format, profiles.filaments.length]);
}

// The verifier's combination excludes the build to avoid a circular manifest digest.
// The editor key must include it: even an adapter-only update invalidates a plate.
export async function identify(selected: ResolvedSelection) {
  const { build, distribution, profiles, target, format } = selected;
  if (build.runtime !== "slice-v1") return { status: "refused", reason: "selection" } as const;
  const pin: SlicePin = {
    id: build.packageId,
    version: build.packageVersion,
    sha256: build.manifestSha256,
    runtime: build.runtime,
    adapterSha256: build.adapterSha256,
    artifactSha256: build.artifactSha256,
    distributionId: distribution.id,
    catalogSha256: profiles.catalogSha256,
    combinationSha256: await digest([distribution, profiles, target, format]),
  };
  const selection = { distributionId: distribution.id, key: await digest(selected), slots: profiles.filaments.length };
  return {
    status: "ready",
    pin: Object.freeze(pin),
    selection: Object.freeze(selection),
    native: structuredClone(selected),
    nativeContext: nativeContext(selected),
  } as const;
}
