import type { Design } from "../design/design";
import type { Input } from "../design/fields";
import { evaluate } from "../design/formula/evaluate";
import { parameterValues } from "../design/formula/parameters";
import { type LineCurve, usableLine } from "../engine/profile";

/** The first sketch version that can keep construction lines. */
export const CONSTRUCTION_SKETCH_VERSION = 11;
export const MAX_CONSTRUCTION_LINES = 64;

export const CONSTRUCTION_FIELDS = ["startX", "startY", "endX", "endY"] as const;

/**
 * A straight guide between two places in the sketch plane. It is kept with the sketch and drawn
 * while sketching, but it is never part of the outline, so it cannot open, cross or close a profile.
 */
export type ConstructionLine<T> = { readonly id: string } & {
  readonly [Field in (typeof CONSTRUCTION_FIELDS)[number]]: T;
};

const place = { kind: "formula", of: "length" } as const;

export const constructionField = {
  kind: "list",
  of: {
    kind: "group",
    fields: { id: { kind: "item" }, startX: place, startY: place, endX: place, endY: place },
  },
  min: 1,
  max: MAX_CONSTRUCTION_LINES,
  optional: true,
} as const;

/** Each construction line has its own ID, so an edit names the same line after a rebuild. */
export function invalidConstruction(input: Input) {
  const lines = input["construction"];
  if (!Array.isArray(lines)) return undefined;
  const ids = lines.map((line) => (line as { readonly id?: unknown }).id);
  const repeated = ids.findIndex((id, at) => ids.indexOf(id) !== at);
  return repeated < 0 ? undefined : `construction.${repeated}.id`;
}

/** The lines to draw, or nothing when one of them has no length. */
export function constructionCurves(lines: readonly ConstructionLine<number>[] = []): readonly LineCurve[] | undefined {
  const curves = lines.map(
    ({ id, startX, startY, endX, endY }): LineCurve => ({
      kind: "line",
      item: id,
      from: [startX, startY],
      to: [endX, endY],
    }),
  );
  return curves.every(({ from, to }) => usableLine(from, to)) ? curves : undefined;
}

export function readConstruction(lines: readonly ConstructionLine<string>[] | undefined, design: Design) {
  if (!lines?.length) return [];
  const parameters = parameterValues(design.parameters);
  if (!parameters.ok) return undefined;
  const read: ConstructionLine<number>[] = [];
  for (const { id, ...places } of lines) {
    const [startX, startY, endX, endY] = CONSTRUCTION_FIELDS.map((field) =>
      evaluate(places[field], "length", parameters.values),
    );
    if (!startX?.ok || !startY?.ok || !endX?.ok || !endY?.ok) return undefined;
    read.push({ id, startX: startX.value, startY: startY.value, endX: endX.value, endY: endY.value });
  }
  return constructionCurves(read);
}
