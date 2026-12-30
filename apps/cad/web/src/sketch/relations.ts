import { isRecord } from "@prism3d/shared/cad/shape";
import { type Input, readInput } from "../design/fields";
import { evaluate, type Values } from "../design/formula/evaluate";
import { isItemName } from "../design/names";

export const RELATION_VERSION = 15;
export type LineRelation<T> = { readonly first: string; readonly second: string } & (
  | { readonly kind: "equal" | "parallel" | "perpendicular" }
  | { readonly kind: "angle"; readonly angle: T }
  | { readonly kind: "distance"; readonly distance: T }
);

const item = { kind: "item" } as const;
const relation = {
  first: item,
  second: item,
  kind: { kind: "choice", from: ["equal", "parallel", "perpendicular", "angle", "distance"] },
  angle: { kind: "formula", of: "angle", optional: true },
  distance: { kind: "formula", of: "length", optional: true },
} as const;

export const relationFields = {
  relations: {
    kind: "list",
    of: { kind: "group", fields: relation },
    min: 0,
    // Bound graph work even for redundant links in an imported sketch.
    max: 512,
    optional: true,
  },
  equalSides: { kind: "choice", from: ["width", "height"], optional: true },
} as const;

function authorLines(segments: readonly unknown[]) {
  const ids = new Set<string>();
  for (const segment of segments) {
    if (!isRecord(segment)) continue;
    const { kind, id } = segment;
    if ((kind === undefined || kind === "line") && isItemName(id)) ids.add(id);
  }
  return ids;
}

function invalidPair(value: unknown, ids: ReadonlySet<string>, pairs: Set<string>) {
  if (!isRecord(value)) return "kind";
  const { first, second, kind } = value;
  if (typeof first !== "string" || !ids.has(first)) return "first";
  if (typeof second !== "string" || !ids.has(second) || first === second) return "second";
  const key = `${kind}:${[first, second].sort().join(":")}`;
  if (pairs.has(key)) return "second";
  pairs.add(key);
  return ["angle", "distance"].find((field) => Object.hasOwn(value, field) !== (kind === field));
}

export function invalidRelations({ shape, segments, relations }: Input) {
  if (relations === undefined) return undefined;
  if (shape !== "line" && shape !== "path") return "relations";
  if (!Array.isArray(segments) || !Array.isArray(relations)) return "relations";
  const ids = authorLines(segments);
  const pairs = new Set<string>();
  for (const [at, pair] of relations.entries()) {
    const field = invalidPair(pair, ids, pairs);
    if (field) return `relations.${at}.${field}`;
  }
  return undefined;
}

function readPair(pair: LineRelation<string>, values: Values): LineRelation<number> | undefined {
  if (pair.kind === "angle") {
    const angle = evaluate(pair.angle, "angle", values);
    return angle.ok ? { ...pair, angle: angle.value } : undefined;
  }
  if (pair.kind === "distance") {
    const distance = evaluate(pair.distance, "length", values);
    return distance.ok ? { ...pair, distance: distance.value } : undefined;
  }
  return pair;
}

/** Use the saved field rules in drafts too, before dereferencing or evaluating either dimension. */
export function readRelations(input: Input & { readonly relations?: readonly LineRelation<string>[] }, values: Values) {
  const { relations } = input;
  if (relations === undefined) return [];
  if (!readInput(relationFields, { relations }).ok || invalidRelations(input)) return undefined;
  const resolved = relations.map((pair) => readPair(pair, values));
  return resolved.every((pair) => pair !== undefined) ? resolved : undefined;
}
