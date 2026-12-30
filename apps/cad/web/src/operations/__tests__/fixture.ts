import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { Recipe } from "@prism3d/cad-sdk";
import type { ExtensionManifest } from "@prism3d/extensions";
import type { CadPin } from "@prism3d/extensions/cad";

const encode = (value: string) => new TextEncoder().encode(value);
const hash = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const name = (value: string) => [value.length, ...encode(value)];
const section = (id: number, ...body: number[]) => [id, body.length, ...body];

const instructions = {
  echo: [0x20, 0],
  spin: [0x03, 0x40, 0x0c, 0, 0x0b, 0x20, 0],
  short: [0x41, 2],
  // Request another page. Report a complete point only if memory actually grew.
  growth: [0x41, 1, 0x40, 0, 0x41, 1, 0x46, 0x04, 0x7f, 0x41, 3, 0x05, 0x41, 0, 0x0b],
};

type Work = keyof typeof instructions;

function moduleBytes(work: Work) {
  const code = instructions[work];
  const body = [0, ...code, 0x0b];
  return new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, 1, 0x60, 1, 0x7f, 1, 0x7f),
    ...section(2, 1, ...name("host"), ...name("memory"), 2, 1, 1, 1),
    ...section(3, 1, 0),
    ...section(7, 1, ...name("evaluate"), 0, 0),
    ...section(10, 1, body.length, ...body),
  ]);
}

const point = "fixture.xyz-u8";

function packageFixture(work: Work) {
  const module = moduleBytes(work);
  const descriptor = {
    adapterSha256: hash("test fixture: one 3-byte point"),
    operation: "fixture.echo-point",
    operationVersion: 1,
    input: point,
    output: point,
    target: "fixture.wasm32",
  };
  const parts = [
    { role: "module", name: "point.wasm", bytes: module },
    { role: "data", name: "compatibility.json", bytes: encode(JSON.stringify(descriptor)) },
    { role: "license", name: "license.txt", bytes: encode("Test fixture; same license as the repository.") },
    { role: "notices", name: "notices.txt", bytes: encode("Prism3D contributors") },
    { role: "source", name: "source.txt", bytes: encode(`Synthetic point fixture: ${work}`) },
  ] as const;
  const manifest: ExtensionManifest = {
    id: `fixture.cad.${work}`,
    version: "1",
    publisher: "prism3d",
    kind: "cad-engine",
    runtime: "cad-v1",
    host: { min: 1, max: 1 },
    protocol: { min: 1, max: 1 },
    permissions: ["input", "output"],
    artifacts: parts.map(({ role, name, bytes }) => ({ role, name, bytes: bytes.length, sha256: hash(bytes) })),
  };
  const selection: CadPin = {
    ...descriptor,
    id: manifest.id,
    version: manifest.version,
    sha256: hash(JSON.stringify(manifest)),
    engineSha256: hash(module),
    runtime: "cad-v1",
  };
  const source = [4, 6, 8];
  const recipe: Recipe = {
    protocol: 1,
    pins: { engine: selection.engineSha256, adapter: selection.adapterSha256, extension: selection.sha256 },
    operation: descriptor.operation,
    version: descriptor.operationVersion,
    parameters: {},
    toleranceMm: 0.01,
    inputs: [
      {
        id: "input",
        representation: point,
        bytes: 3,
        sha256: hash(Uint8Array.from(source)),
        space: "design",
        units: "mm",
        references: [],
      },
    ],
    outputs: [{ id: "named-output", representation: point }],
  };
  return {
    manifest,
    selection,
    bytes: Buffer.concat(parts.map(({ bytes }) => bytes)),
    source,
    json: JSON.stringify(recipe, null, 2),
    recipe,
  };
}

function signCatalog<T extends string>(packages: Readonly<Record<T, ReturnType<typeof packageFixture>>>) {
  const keys = generateKeyPairSync("ed25519");
  const { x } = keys.publicKey.export({ format: "jwk" });
  if (!x) throw new Error("Missing fixture public key");
  const publicKey = Buffer.from(x, "base64url").toString("hex");
  const manifests = Object.values<ReturnType<typeof packageFixture>>(packages).map(({ manifest }) => manifest);
  function signed(sequence: number, withdrawn?: ExtensionManifest) {
    const approved = manifests.filter((manifest) => manifest !== withdrawn);
    const revoked = withdrawn ? [{ id: withdrawn.id, version: withdrawn.version }] : [];
    const payload = JSON.stringify({ schema: 1, sequence, expiresAt: 4102444800000, approved, revoked });
    return { payload, signature: sign(null, Buffer.from(payload), keys.privateKey).toString("hex") };
  }
  return { packages, publicKey, catalog: signed(1), withdraw: (work: T) => signed(2, packages[work].manifest) };
}

export function signedFixture(work: Work = "echo") {
  const item = packageFixture(work);
  const { publicKey, catalog, withdraw } = signCatalog({ item });
  return { ...item, publicKey, catalog, withdrawal: withdraw("item") };
}

export function installedFixtures() {
  return signCatalog({
    echo: packageFixture("echo"),
    growth: packageFixture("growth"),
    short: packageFixture("short"),
    spin: packageFixture("spin"),
  });
}
