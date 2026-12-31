import { type Marks, NO_MARKS, type Sight, type Vector, type ViewportPoint } from "@prism3d/shared/viewport";
import { placeTriangle, type Segment, type Triangle, triangleAt, triangleNormal } from "../measure/mesh-triangles";
import { meshPicker } from "../measure/part-picker";
import type { EditorPlateId } from "../open/editor-document";
import type { ModelPlacement, PlacementScene, PlacementSession } from "../open/model-placement";
import { partKey } from "../open/part-placements";
import type { PreviewOccurrence } from "../open/preview-selection";
import { frontFace, type HullModel, occurrenceHull } from "./convex-hull";
import { layFlat } from "./lay-flat";

export type FacePixel = Pick<ViewportPoint, "x" | "y">;
export type FaceMode = "hull" | "triangle";
export const faceMessages = {
  miss: "No model face there. Choose a flat surface instead.",
  ambiguous: "This face could not be verified. Choose a flat surface instead.",
  unsupported: "The part cannot rest on this face. Choose another flat surface.",
  below: "The part can't rest on this triangle. Some of it would be below the plate.",
  unchanged: "This face is already flat on the plate.",
  stale: "The plate geometry changed. Choose a face again.",
} as const;
export type FaceMessage = keyof typeof faceMessages;

const blue = [0.1, 0.63, 0.92] as const;
type Hit = NonNullable<ReturnType<ReturnType<typeof meshPicker>>>;
type Candidate = {
  readonly occurrence: PreviewOccurrence;
  readonly marks: Marks;
  readonly current: () => boolean;
  readonly commit: () => boolean;
};
type Seat = Candidate | FaceMessage | "empty";

function noticeFor(reason: ReturnType<typeof layFlat>, mode: FaceMode): FaceMessage {
  if (reason.status === "unchanged") return "unchanged";
  if (reason.status !== "refused") return "ambiguous";
  if (reason.reason === "below-plate") return mode === "triangle" ? "below" : "unsupported";
  return reason.reason === "unsupported-face" ? "unsupported" : "ambiguous";
}

function anchorAt(sight: Sight, pixel: FacePixel, depth: number): Vector {
  const [x, y, z] = sight.under(pixel.x, pixel.y);
  const [dx, dy, dz] = sight.toward;
  return [x + depth * dx, y + depth * dy, z + depth * dz];
}

function stroke(segments: readonly Segment[], width: number) {
  const points = new Float32Array(segments.length * 6);
  for (const [index, [a, b]] of segments.entries()) points.set([...a, ...b], index * 6);
  return { points, color: blue, width };
}

function triangleOutline([a, b, c]: Triangle): Segment[] {
  return [
    [a, b],
    [b, c],
    [c, a],
  ];
}

function leadTriangle(triangles: readonly Triangle[], triangle: number): readonly Triangle[] {
  const hit = triangles[triangle];
  return hit ? [hit, ...triangles.filter((_, index) => index !== triangle)] : triangles;
}

export class FacePlacement {
  readonly #pick;
  readonly #hulls = new WeakMap<PreviewOccurrence, HullModel | "invalid">();
  #mode: FaceMode = "hull";
  #aimed: { readonly key: string; readonly result: Candidate | FaceMessage } | undefined;
  #chosen: Candidate | undefined;
  message: FaceMessage | undefined;

  constructor(
    private readonly model: ModelPlacement,
    private readonly plate: EditorPlateId,
    readonly scene: PlacementScene,
  ) {
    this.#pick = meshPicker(scene.bodies);
  }

  get mode() {
    return this.#mode;
  }

  set mode(next: FaceMode) {
    if (next === this.#mode) return;
    this.#mode = next;
    this.clear();
  }

  get marks(): Marks {
    const candidate = this.#chosen ?? this.#aimed?.result;
    return candidate && typeof candidate !== "string" && candidate.current() ? candidate.marks : NO_MARKS;
  }

  get chosen() {
    return this.#chosen?.occurrence;
  }

  get current() {
    return this.#chosen?.current() ?? true;
  }

  clear() {
    this.#aimed = this.#chosen = undefined;
    this.message = undefined;
  }

  stale() {
    this.clear();
    this.message = "stale";
  }

  aim(sight: Sight, pixel: FacePixel | undefined) {
    if (this.#chosen || this.message) return;
    const hit = pixel && this.#pick(sight, pixel);
    if (!pixel || !hit) {
      this.#aimed = undefined;
      return;
    }
    const key = this.#hoverKey(sight, pixel, hit);
    if (key === this.#aimed?.key) return;
    const result = this.#candidate(sight, pixel, hit);
    this.#aimed = result === "empty" ? undefined : { key, result };
  }

  choose(sight: Sight, pixel: FacePixel) {
    this.clear();
    const hit = this.#pick(sight, pixel);
    if (!hit) {
      this.message = "miss";
      return;
    }
    const result = this.#candidate(sight, pixel, hit);
    if (result === "empty") return;
    if (typeof result === "string") this.message = result;
    else this.#chosen = result;
  }

  confirm() {
    const chosen = this.#chosen;
    if (!chosen) return false;
    this.clear();
    if (!chosen.current()) {
      this.message = "stale";
      return false;
    }
    if (chosen.commit()) return true;
    this.message = "ambiguous";
    return false;
  }

  #hoverKey(sight: Sight, pixel: FacePixel, hit: Hit) {
    const mesh = `${this.#mode}:${hit.body.id}:${hit.corners.join(",")}:${hit.tied}`;
    if (this.#mode !== "hull" || hit.tied) return mesh;
    const at = this.scene.bodies.indexOf(hit.body);
    const occurrence = this.scene.occurrences.find(({ start, end }) => start <= at && at < end);
    if (!occurrence) return mesh;
    const hull = this.#hull(occurrence, this.scene.bodies.slice(occurrence.start, occurrence.end));
    if (hull === "invalid") return `${mesh}:invalid`;
    const picked = frontFace(hull.faces, { at: sight.under(pixel.x, pixel.y), toward: sight.toward });
    return `${mesh}:${picked?.index ?? "none"}`;
  }

  #candidate(sight: Sight, pixel: FacePixel, hit: Hit): Seat {
    if (hit.tied) return "ambiguous";
    const at = this.scene.bodies.indexOf(hit.body);
    const occurrence = this.scene.occurrences.find(({ start, end }) => start <= at && at < end);
    if (!occurrence) return "ambiguous";
    const session = this.model.begin(this.plate, this.scene, new Set([partKey(occurrence.part)]));
    if (!session) return "stale";
    const bodies = this.scene.bodies.slice(occurrence.start, occurrence.end);
    return this.#mode === "triangle"
      ? this.#triangle(sight, pixel, hit, occurrence, session, bodies)
      : this.#hullFace(sight, pixel, occurrence, session, bodies);
  }

  #triangle(
    sight: Sight,
    pixel: FacePixel,
    hit: Hit,
    occurrence: PreviewOccurrence,
    session: PlacementSession,
    bodies: PlacementScene["bodies"],
  ): Seat {
    const corner = hit.corners.length === 1 ? hit.corners[0] : undefined;
    if (corner === undefined) return "ambiguous";
    const triangle = placeTriangle(triangleAt(hit.body.geometry, corner), hit.body.transform);
    if (!triangleNormal(triangle)) return "empty";
    return this.#seat(sight, pixel, hit.depth, [triangle], triangleOutline(triangle), occurrence, session, bodies);
  }

  #hullFace(
    sight: Sight,
    pixel: FacePixel,
    occurrence: PreviewOccurrence,
    session: PlacementSession,
    bodies: PlacementScene["bodies"],
  ): Seat {
    const hull = this.#hull(occurrence, bodies);
    if (hull === "invalid") return "ambiguous";
    const line = { at: sight.under(pixel.x, pixel.y), toward: sight.toward };
    const picked = frontFace(hull.faces, line);
    const face = picked && hull.faces[picked.index];
    if (!picked || !face) return "ambiguous";
    return this.#seat(
      sight,
      pixel,
      picked.depth,
      leadTriangle(face.triangles, picked.triangle),
      face.outline,
      occurrence,
      session,
      bodies,
      hull.edges,
    );
  }

  #hull(occurrence: PreviewOccurrence, bodies: PlacementScene["bodies"]) {
    const cached = this.#hulls.get(occurrence);
    if (cached) return cached;
    const hull = occurrenceHull(bodies);
    this.#hulls.set(occurrence, hull);
    return hull;
  }

  #seat(
    sight: Sight,
    pixel: FacePixel,
    depth: number,
    triangles: readonly Triangle[],
    outline: readonly Segment[],
    occurrence: PreviewOccurrence,
    session: PlacementSession,
    bodies: PlacementScene["bodies"],
    hullEdges?: readonly Segment[],
  ): Candidate | FaceMessage {
    const result = layFlat({ face: triangles, bodies, anchor: anchorAt(sight, pixel, depth) });
    if (result.status !== "ready") return noticeFor(result, this.#mode);
    const strokes = hullEdges?.length ? [stroke(hullEdges, 1), stroke(outline, 3)] : [stroke(outline, 3)];
    return {
      occurrence,
      marks: { tints: [], strokes },
      current: session.current,
      commit: () => session.commit({ type: "lay-flat", correction: result.correction }),
    };
  }
}
