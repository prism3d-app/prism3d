import { isBodyId, MAX_BODY_NAMES } from "../design/design";
import { type Check, isList, isVersion, readShape } from "../design/shape";
import { digestOf, isDigest } from "./digest";

/** A closed surface in millimetres. */
export interface Mesh {
  /** x, y and z of each point. */
  readonly points: Float32Array;
  /** The three points of each triangle, counted from 0. */
  readonly triangles: Uint32Array;
}

export interface ResultBody {
  readonly id: string;
  readonly mesh: Mesh;
}

/** What a design last built. It can always be built again, so it is never the source of a value. */
export interface Result {
  /** The `design.json` it was built from. */
  readonly design: string;
  readonly bodies: readonly ResultBody[];
}

/** Gives the bytes of a file in the package. */
type ReadFile = (path: string) => Promise<Uint8Array<ArrayBuffer>>;

const VERSION = 1;
const CORNER = 3 * Float32Array.BYTES_PER_ELEMENT;

const isOne: Check<typeof VERSION> = (value): value is typeof VERSION => value === VERSION;
const resultShape = { version: isOne, design: isDigest, bodies: isList };
const bodyShape = { id: isBodyId, points: isVersion, triangles: isVersion, mesh: isDigest };

export const pathOfMesh = (digest: string) => `result/${digest}`;

/** The points, then the triangles. Every browser keeps numbers in the same order as the file: smallest byte first. */
function bytesOf({ points, triangles }: Mesh) {
  const bytes = new Uint8Array(points.byteLength + triangles.byteLength);
  bytes.set(new Uint8Array(points.buffer, points.byteOffset, points.byteLength));
  bytes.set(new Uint8Array(triangles.buffer, triangles.byteOffset, triangles.byteLength), points.byteLength);
  return bytes;
}

function meshFrom(bytes: Uint8Array<ArrayBuffer>, points: number, triangles: number): Mesh | undefined {
  if (bytes.length !== (points + triangles) * CORNER) return undefined;
  const mesh = {
    points: new Float32Array(bytes.buffer, bytes.byteOffset, points * 3),
    triangles: new Uint32Array(bytes.buffer, bytes.byteOffset + points * CORNER, triangles * 3),
  };
  return mesh.points.every(Number.isFinite) && mesh.triangles.every((point) => point < points) ? mesh : undefined;
}

async function readMesh(listed: { points: number; triangles: number; mesh: string }, read: ReadFile) {
  const bytes = await read(pathOfMesh(listed.mesh));
  return digestOf(bytes) === listed.mesh ? meshFrom(bytes, listed.points, listed.triangles) : undefined;
}

/** `result.json`, and the meshes by their path. Bodies with the same shape share one. */
export function writeResult({ design, bodies }: Result) {
  const meshes = new Map<string, Uint8Array>();
  const describe = (mesh: Mesh) => {
    const bytes = bytesOf(mesh);
    const digest = digestOf(bytes);
    meshes.set(pathOfMesh(digest), bytes);
    return { points: mesh.points.length / 3, triangles: mesh.triangles.length / 3, mesh: digest };
  };
  // Thousands of bodies can share one large mesh, so each is copied and hashed only once.
  const described = new Map([...new Set(bodies.map(({ mesh }) => mesh))].map((mesh) => [mesh, describe(mesh)]));
  const listed = bodies.map(({ id, mesh }) => ({ id, ...described.get(mesh) }));
  return { text: `${JSON.stringify({ version: VERSION, design, bodies: listed }, null, 2)}\n`, meshes };
}

const fits = ({ points: xyz, triangles: corners }: Mesh, points: number, triangles: number) =>
  xyz.length === points * 3 && corners.length === triangles * 3;

/** The result, or undefined when any of it does not fit. */
export async function readResult(file: unknown, read: ReadFile): Promise<Result | undefined> {
  const shape = readShape(file, resultShape);
  if (!shape.ok || shape.value.bodies.length > MAX_BODY_NAMES) return undefined;
  const bodies = new Map<string, ResultBody>();
  // Thousands of bodies can name one large mesh, so each is read only once.
  const meshes = new Map<string, Mesh>();
  for (const listed of shape.value.bodies) {
    const body = readShape(listed, bodyShape);
    if (!body.ok || bodies.has(body.value.id)) return undefined;
    const { id, points, triangles, mesh: digest } = body.value;
    const mesh = meshes.get(digest) ?? (await readMesh(body.value, read));
    if (!mesh || !fits(mesh, points, triangles)) return undefined;
    meshes.set(digest, mesh);
    bodies.set(id, { id, mesh });
  }
  return { design: shape.value.design, bodies: [...bodies.values()] };
}
