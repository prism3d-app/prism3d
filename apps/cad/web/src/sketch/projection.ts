import type { Site } from "../build/build-step";
import { StepFailure } from "../build/failure";
import type { Input } from "../design/fields";
import { type EdgeReference, readReference, sameReference } from "../design/references";
import type { Profile } from "../engine/engine";
import { frameOf, projectEdge } from "../engine/project-edge";

/** The first sketch version that can keep edges projected from the model. */
export const PROJECTION_SKETCH_VERSION = 12;
export const MAX_PROJECTIONS = 64;

/**
 * An edge of the model, dropped straight onto the sketch plane. Only the edge is saved, so the curve follows the
 * model when it changes. Like a construction line, it is a guide and never part of the outline.
 */
export type Projection = { readonly id: string; readonly edge: EdgeReference };

export const projectionField = {
  kind: "list",
  of: { kind: "group", fields: { id: { kind: "item" }, edge: { kind: "reference", to: ["edge"] } } },
  min: 1,
  max: MAX_PROJECTIONS,
  optional: true,
} as const;

const repeated = <T>(all: readonly T[], same: (a: T, b: T) => boolean) =>
  all.findIndex((one, at) => all.findIndex((other) => same(one, other)) !== at);

/** Each projection has its own ID and its own edge, so a failure can name the one to pick again. */
export function invalidProjections(input: Input) {
  const projections = input["projections"];
  if (!Array.isArray(projections)) return undefined;
  const rows = projections.map((row) => row as { readonly id?: unknown; readonly edge?: unknown });
  const id = repeated(rows, (a, b) => a.id === b.id);
  if (id >= 0) return `projections.${id}.id`;
  const edges = rows.map(({ edge }) => readReference(edge));
  const edge = repeated(edges, (a, b) => !!a && !!b && sameReference(a, b));
  return edge < 0 ? undefined : `projections.${edge}.edge`;
}

/** Each projected edge is found again, and drawn again, on every build. */
export function withProjections(sketch: Profile, projections: readonly Projection[] | undefined, site: Site) {
  if (!projections) return { sketch };
  const frame = frameOf(sketch);
  const projected = projections.map(({ id, edge }, at) => {
    const curve = site.edge(edge);
    const drawn = curve && projectEdge(id, curve, frame);
    // An edge that is found but has no exact curve here is never swapped for a nearby or approximate one.
    if (!drawn) throw new StepFailure({ reason: "projection", field: `input.projections.${at}.edge` });
    return drawn;
  });
  return { sketch: { ...sketch, projected } };
}
