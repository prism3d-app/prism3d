import { type Marks, NO_MARKS, type Sight, type Vector, type ViewportPoint } from "@prism3d/shared/viewport";
import { MAX_FACE_HITS, meshPicker } from "../measure/part-picker";
import { planarRegion } from "../measure/planar-region";
import { planeTopology } from "../measure/plane-topology";
import type { EditorPlateId } from "../open/editor-document";
import type { ModelPlacement, PlacementScene } from "../open/model-placement";
import { partKey } from "../open/part-placements";
import type { PreviewOccurrence } from "../open/preview-selection";
import { layFlat } from "./lay-flat";

export type FacePixel = Pick<ViewportPoint, "x" | "y">;
export const faceMessages = {
  miss: "No model face there. Choose a flat surface instead.",
  curved: "This surface is curved. Choose a flat surface instead.",
  ambiguous: "This face could not be verified. Choose a flat surface instead.",
  dense: "This surface is too complex to verify. Choose another face or simplify the mesh.",
  unsupported: "The part cannot rest on this face. Choose another flat surface.",
  unchanged: "This face is already flat on the plate.",
  stale: "The plate geometry changed. Choose a face again.",
} as const;
export type FaceMessage = keyof typeof faceMessages;

type Candidate = {
  readonly occurrence: PreviewOccurrence;
  readonly marks: Marks;
  readonly current: () => boolean;
  readonly commit: () => boolean;
};

// Bound adjacency allocations. A dense body can still be selected by checking
// only the triangles on the picked plane and their edge neighbors.
const MAX_FACE_TOPOLOGY = 100_000;
const blue = [0.1, 0.63, 0.92] as const;

type Hit = NonNullable<ReturnType<ReturnType<typeof meshPicker>>>;
function dense(body: Hit["body"]) {
  return (body.geometry.triangles?.length ?? body.geometry.points.length / 3) > 3 * MAX_FACE_TOPOLOGY;
}

function readFace({ body, corners, tied }: Hit) {
  if (tied || corners.length >= MAX_FACE_HITS) return;
  const subset = dense(body) ? planeTopology(body, corners, MAX_FACE_TOPOLOGY) : { body, corners };
  if (!subset || subset === "limit") return subset;
  return connectedFace(subset);
}

function connectedFace({ body, corners }: Pick<Hit, "body" | "corners">) {
  const corner = corners[0];
  if (corner === undefined) return;
  const patch = planarRegion(body, corner / 3);
  return patch && corners.every((at) => patch.members.has(at / 3)) ? patch : undefined;
}

function noticeFor(reason: ReturnType<typeof layFlat>) {
  if (reason.status === "unchanged") return "unchanged";
  if (reason.status === "refused" && reason.reason === "unsupported-face") return "unsupported";
  return "ambiguous";
}

export class FacePlacement {
  readonly #pick;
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
    // Dense topology is built on an explicit pick, not on every pointer frame.
    if (!pixel || !hit || dense(hit.body)) {
      this.#aimed = undefined;
      return;
    }
    // Moving within one triangle does not change its eligibility. Only confirmation
    // needs a correction computed from the exact point the person picked.
    const key = JSON.stringify([hit.body.id, hit.corners, hit.tied]);
    if (key !== this.#aimed?.key) this.#aimed = { key, result: this.#candidate(sight, pixel, hit) };
  }

  choose(sight: Sight, pixel: FacePixel) {
    this.clear();
    const hit = this.#pick(sight, pixel);
    const result = hit ? this.#candidate(sight, pixel, hit) : "miss";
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

  #candidate(sight: Sight, pixel: FacePixel, hit: Hit): FaceMessage | Candidate {
    const at = this.scene.bodies.indexOf(hit.body);
    const occurrence = this.scene.occurrences.find(({ start, end }) => start <= at && at < end);
    if (!occurrence) return "ambiguous";
    const session = this.model.begin(this.plate, this.scene, new Set([partKey(occurrence.part)]));
    if (!session) return "stale";
    const patch = readFace(hit);
    if (patch === "limit") return "dense";
    if (!patch) return "ambiguous";
    // A tangent join between patches indicates a tessellated surface, not a supporting face.
    if (patch.outline.some(({ sharp }) => !sharp)) return "curved";
    const [x, y, z] = sight.under(pixel.x, pixel.y);
    const [dx, dy, dz] = sight.toward;
    const anchor: Vector = [x + hit.depth * dx, y + hit.depth * dy, z + hit.depth * dz];
    const bodies = this.scene.bodies.slice(occurrence.start, occurrence.end);
    const result = layFlat({ face: patch.triangles, bodies, anchor });
    if (result.status !== "ready") return noticeFor(result);
    const points = new Float32Array(patch.outline.flatMap(({ ends: [a, b] }) => [...a, ...b]));
    return {
      occurrence,
      marks: { tints: [], strokes: [{ points, color: blue, width: 3 }] },
      current: session.current,
      commit: () => session.commit({ type: "lay-flat", correction: result.correction }),
    };
  }
}
