import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { ExtensionManifest } from "@prism3d/extensions";
import type { SlicePin } from "@prism3d/extensions/slicer";
import type { EngineDescription } from "@prism3d/slicer-sdk/protocol";

const encoder = new TextEncoder();
const hash = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const name = (value: string) => [value.length, ...encoder.encode(value)];
const section = (id: number, ...bytes: number[]) => [id, bytes.length, ...bytes];
const host = name("host");

// Synthetic slice-v1: report 25%, copy exactly the selected mesh into output and return its size.
// The second package has a distinct progress constant. Neither produces a toolpath.
function echo(percent: number) {
  const body = [0, 0x41, percent, 0x10, 3, 0x41, 0, 0x20, 0, 0x10, 2, 0x20, 0, 0x0b];
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, 4, 96, 2, 127, 127, 0, 96, 3, 127, 127, 127, 0, 96, 1, 127, 0, 96, 1, 127, 1, 127),
    ...section(
      2,
      5,
      ...host,
      ...name("memory"),
      2,
      1,
      16,
      16,
      ...host,
      ...name("scratch"),
      0,
      0,
      ...host,
      ...name("read"),
      0,
      1,
      ...host,
      ...name("write"),
      0,
      0,
      ...host,
      ...name("progress"),
      0,
      2,
    ),
    ...section(3, 1, 3),
    ...section(7, 1, ...name("slice"), 0, 4),
    ...section(10, 1, body.length, ...body),
  ]);
}

export function fixture(engine: EngineDescription, id: string, percent: number) {
  const { target, format, build } = engine.selection;
  const distribution = { ...engine.selection.distribution, id };
  const profiles = { ...engine.selection.profiles, distributionId: id };
  const compatibility = {
    distributionId: id,
    adapterSha256: build.adapterSha256,
    catalogSha256: profiles.catalogSha256,
    combinationSha256: hash(JSON.stringify([distribution, profiles, target, format])),
  };
  const module = echo(percent);
  const files = [
    { role: "module", name: "echo.wasm", bytes: module },
    { role: "data", name: "compatibility.json", bytes: encoder.encode(JSON.stringify(compatibility)) },
    { role: "license", name: "license.txt", bytes: encoder.encode("CC0-1.0") },
    { role: "notices", name: "notices.txt", bytes: encoder.encode("Test only") },
    { role: "source", name: "source.txt", bytes: encoder.encode("Synthetic mesh echo") },
  ] as const;
  const manifest: ExtensionManifest = {
    id: `fixture.${id}`,
    version: "1",
    publisher: "prism3d",
    kind: "slicing-engine",
    runtime: "slice-v1",
    host: { min: 1, max: 1 },
    protocol: { min: 1, max: 1 },
    permissions: ["input", "output", "progress"],
    artifacts: files.map(({ role, name, bytes }) => ({ role, name, bytes: bytes.length, sha256: hash(bytes) })),
  };
  const pin: SlicePin = {
    ...compatibility,
    id: manifest.id,
    version: manifest.version,
    runtime: "slice-v1",
    sha256: hash(JSON.stringify(manifest)),
    artifactSha256: hash(module),
  };
  const selected = { ...build, packageId: pin.id, manifestSha256: pin.sha256, artifactSha256: pin.artifactSha256 };
  const selection = { ...engine.selection, distribution, profiles, build: selected };
  const bytes = new Uint8Array(files.flatMap((file) => Array.from(file.bytes)));
  return { manifest, pin, bytes, engine: { ...engine, selection } };
}

export type Fixture = ReturnType<typeof fixture>;

export function approve(fixtures: readonly Fixture[]) {
  const keys = generateKeyPairSync("ed25519");
  const { x } = keys.publicKey.export({ format: "jwk" });
  if (!x) throw new Error("Missing test public key");
  const publicKey = Buffer.from(x, "base64url").toString("hex");
  const approved = fixtures.map((item) => item.manifest);
  const payload = JSON.stringify({ schema: 1, sequence: 1, expiresAt: 4102444800000, approved, revoked: [] });
  const signature = sign(null, Buffer.from(payload), keys.privateKey).toString("hex");
  return { publicKey, approval: { payload, signature } };
}
