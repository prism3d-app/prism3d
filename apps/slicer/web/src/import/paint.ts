import type { PlacedPart } from "@prism3d/shared/three-mf";
import type { Model, Warning } from "./settings";

type Mesh = PlacedPart["mesh"];
type Channel = "filament" | "seam" | "supports" | "fuzzy-skin";
type Column = Iterable<readonly [number, string]>;
type Encoding = "bambu" | "1" | "2";
interface DocumentPaint {
  readonly path: string;
  readonly versions: ReadonlyMap<Channel, string>;
  readonly warnings: Warning[];
  readonly unknown: Set<string>;
}

/** Preorder, in file traversal order. A split has sides + 1 children. Edge is opposite the named vertex. */
interface Visitor {
  split(face: number, sides: number, edge: number): void;
  /** 0 inherits, positive states are filament numbers or 1 = enforce, 2 = block. */
  leaf(face: number, state: number): void;
}

interface Layer {
  readonly kind: Channel;
  readonly attribute: string;
  readonly count: number;
  visit(visitor: Visitor): void;
}

export type Painting = ReadonlyMap<Mesh, readonly Layer[]>;
const PRUSA = "http://schemas.slic3r.org/3mf/2017/06";
const bambu = new Map<string, Channel>([
  ["paint_color", "filament"],
  ["paint_seam", "seam"],
  ["paint_supports", "supports"],
  ["paint_fuzzy_skin", "fuzzy-skin"],
]);
const prusa = new Map<string, Channel>([
  ["mmu_segmentation", "filament"],
  ["custom_seam", "seam"],
  ["custom_supports", "supports"],
  ["fuzzy_skin", "fuzzy-skin"],
]);
const versionKeys = new Map<Channel, string>([
  ["filament", "slic3rpe:MmPaintingVersion"],
  ["supports", "slic3rpe:FdmSupportsPaintingVersion"],
  ["seam", "slic3rpe:SeamPaintingVersion"],
  ["fuzzy-skin", "slic3rpe:FuzzySkinPaintingVersion"],
]);

function channel(attribute: string, namespace: string | null) {
  if (namespace === "") return bambu.get(attribute);
  if (namespace === PRUSA) return prusa.get(attribute.slice(attribute.indexOf(":") + 1));
  return undefined;
}

function splitEdge(token: number) {
  const edge = token >> 2;
  // A three-edge split has no distinguished edge. Only zero is defined in its upper bits.
  if (edge === 3 || ((token & 3) === 3 && edge !== 0)) return null;
  return edge;
}

function extendedSlot(encoding: Encoding, digit: () => number) {
  const slot = digit();
  if (slot <= 13) return slot + 3;
  if (encoding === "bambu") {
    // One continuation covers slots 18–32; a second F already exceeds the producer's limit.
    if (slot === 14) return 17;
    if (slot !== 15) return NaN;
    const last = digit();
    return last < 15 ? 18 + last : NaN;
  }
  if (slot !== 14 || encoding !== "2") return NaN;
  return 17 + digit() + 16 * digit();
}

// A face is a stream of hex digits starting at the rightmost one. Validate before visiting so a
// truncated branch can never paint half a face. Pending node count replaces a recursive call stack.
function walk(code: string, encoding: Encoding, color: boolean, face: number, visitor?: Visitor) {
  let cursor = code.length;
  const digit = () => Number.parseInt(code.charAt(--cursor), 16);
  function state(token: number) {
    if (token < 12) return token >> 2;
    return color ? extendedSlot(encoding, digit) : NaN;
  }

  let pending = 1;
  while (pending && cursor > 0) {
    const token = digit();
    if (!Number.isFinite(token)) return false;
    const sides = token & 3;
    if (sides) {
      const edge = splitEdge(token);
      if (edge === null) return false;
      pending += sides;
      visitor?.split(face, sides, edge);
    } else {
      const value = state(token);
      if (!Number.isFinite(value)) return false;
      pending--;
      visitor?.leaf(face, value);
    }
  }
  return pending === 0 && cursor === 0;
}

function layer(kind: Channel, attribute: string, column: Column, encoding: Encoding | null) {
  const valid = (face: number, code: string) => encoding && walk(code, encoding, kind === "filament", face);
  let count = 0;
  let rejected = 0;
  for (const [face, code] of column) {
    if (!code) continue;
    if (valid(face, code)) count++;
    else rejected++;
  }
  // The mesh owns the compact source column. Decode again only when drawing or editing the layer;
  // don't retain a node per subdivision or a second index for every painted triangle.
  const result: Layer = {
    kind,
    attribute,
    count,
    visit(visitor) {
      if (!encoding) return;
      for (const [face, code] of column) {
        if (!code || (rejected && !valid(face, code))) continue;
        walk(code, encoding, kind === "filament", face, visitor);
      }
    },
  };
  return { result, rejected };
}

function readMesh(mesh: Mesh, object: number, { path, versions, warnings, unknown }: DocumentPaint) {
  const layers: Layer[] = [];
  for (const [attribute, column] of mesh.attributes) {
    const kind = channel(attribute, column.namespace);
    if (!kind) {
      unknown.add(attribute);
      continue;
    }
    const version = versions.get(kind);
    const prusaVersion = version === "1" || version === "2" ? version : null;
    const parsed = layer(kind, attribute, column, column.namespace === PRUSA ? prusaVersion : "bambu");
    if (parsed.rejected) warnings.push({ kind: "paint", path, object, attribute, count: parsed.rejected });
    if (parsed.result.count) layers.push(parsed.result);
  }
  return layers;
}

export function painting(source: Model, warnings: Warning[]): Painting {
  const result = new Map<Mesh, Layer[]>();
  for (const document of source.documents.values()) {
    const { path, metadata } = document;
    const unknown = new Set<string>();
    const versions = new Map<Channel, string>();
    for (const [kind, key] of versionKeys) versions.set(kind, metadata.get(key)?.trim() ?? "1");
    const context = { path, versions, unknown, warnings };
    for (const { shape, id } of document.objects.values()) {
      if (!("points" in shape)) continue;
      const layers = readMesh(shape, id, context);
      if (layers.length) result.set(shape, layers);
    }
    for (const attribute of unknown) warnings.push({ kind: "feature", path, feature: `triangle:${attribute}` });
  }
  return result;
}
