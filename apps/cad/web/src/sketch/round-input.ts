import { isRecord } from "@prism3d/shared/cad/shape";
import type { Input } from "../design/fields";
import { MAX_LINE_SEGMENTS } from "./line";
import { RECTANGLE_SIDES } from "./rectangle";

const item = { kind: "item" } as const;
export const roundsField = {
  kind: "list",
  of: { kind: "group", fields: { after: item, id: item, radius: { kind: "formula", of: "length" } } },
  min: 0,
  // The original chain can have a closing line in addition to the entered segments.
  max: MAX_LINE_SEGMENTS + 1,
  optional: true,
} as const;

function savedIds({ shape, segments, close }: Input): Set<string> {
  if (shape === "rectangle") return new Set(RECTANGLE_SIDES);
  const ids = new Set<string>();
  if (Array.isArray(segments)) {
    for (const segment of segments) {
      if (isRecord(segment) && typeof segment["id"] === "string") ids.add(segment["id"]);
    }
  }
  if (typeof close === "string") ids.add(close);
  return ids;
}

/** The schema already checks each field's type. Also reserve IDs even when a closing line is not needed. */
export function invalidRounds(input: Input) {
  const { shape, rounds } = input;
  if (!Array.isArray(rounds)) return undefined;
  if (shape !== "line" && shape !== "path" && shape !== "rectangle") return "rounds";
  return invalidRoundIds(rounds, savedIds(input));
}

function invalidRoundIds(rounds: readonly unknown[], ids: Set<string>) {
  const corners = new Set<string>();
  for (const [index, round] of rounds.entries()) {
    if (!isRecord(round)) return `rounds.${index}.id`;
    const { id, after } = round;
    if (typeof id !== "string" || ids.has(id)) return `rounds.${index}.id`;
    if (typeof after !== "string" || corners.has(after)) return `rounds.${index}.after`;
    ids.add(id);
    corners.add(after);
  }
  return undefined;
}
