import type { Transform, ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import { composePlacement, invertPlacement } from "../placement/affine";
import { type PlateTransformEdit, transformSelection } from "../placement/transform-selection";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import { type CopySource, copySession } from "./model-copy";
import type { PartMembership } from "./part-membership";
import { type PartPlacement, partKey } from "./part-placements";
import { drawablePlacement, type PlatePreview } from "./preview";

export type PlacementScene = Extract<PlatePreview, { status: "ready" }>;
type Observed = { readonly plate: EditorPlateId; readonly membership: PartMembership; readonly revision: number };
type Selected = CopySource & { readonly bodies: readonly ViewBody[] };

export interface PlacementSession {
  current(): boolean;
  commit(edit: PlateTransformEdit): boolean;
}

function select(scene: PlacementScene, keys: ReadonlySet<string>, membership: PartMembership): readonly Selected[] {
  const existing = new Map(membership.placements?.map((entry) => [partKey(entry.part), entry.transform]));
  return scene.occurrences
    .filter(({ part }) => keys.has(partKey(part)))
    .map((occurrence) => ({
      ...occurrence,
      transform: existing.get(partKey(occurrence.part)) ?? IDENTITY,
      bodies: scene.bodies.slice(occurrence.start, occurrence.end),
    }));
}

function fitsBodies(selected: Selected, correction: Transform) {
  const inverse = invertPlacement(selected.transform);
  if (!inverse) return false;
  const delta = composePlacement(correction, inverse);
  return selected.bodies.every(({ transform }) => drawablePlacement(composePlacement(delta, transform ?? IDENTITY)));
}

function placed(selected: readonly Selected[], edit: PlateTransformEdit) {
  const result = transformSelection(selected, edit);
  if (result.status !== "ready") return;
  const placements: PartPlacement[] = [];
  for (const [index, occurrence] of selected.entries()) {
    const transform = result.transforms[index];
    if (!transform || !fitsBodies(occurrence, transform)) return;
    placements.push({ part: occurrence.part, transform });
  }
  return placements;
}

/** A placement edit may only commit against the still-current geometry it was computed from. */
export class ModelPlacement {
  readonly #scenes = new WeakMap<PlacementScene, Observed>();

  constructor(private readonly document: EditorDocument) {}

  observe(result: PlatePreview, plate: EditorPlateId, membership: PartMembership) {
    if (result.status === "ready")
      this.#scenes.set(result, { plate, membership, revision: this.document.revisions.geometry(plate) });
  }

  #active(plate: EditorPlateId, scene: PlacementScene) {
    const scope = this.#scenes.get(scene);
    if (scope?.plate !== plate || scope.revision !== this.document.revisions.geometry(plate)) return;
    return this.document.read(plate)?.membership === scope.membership ? scope.membership : undefined;
  }

  beginCopy(plate: EditorPlateId, scene: PlacementScene, keys: ReadonlySet<string>) {
    const membership = this.#active(plate, scene);
    if (!membership || !keys.size) return;
    const selected = select(scene, keys, membership);
    return selected.length === keys.size ? copySession(this.document, plate, scene, selected) : undefined;
  }

  begin(plate: EditorPlateId, scene: PlacementScene, selectedKeys: ReadonlySet<string>): PlacementSession | undefined {
    const membership = this.#active(plate, scene);
    if (!membership || !selectedKeys.size) return;
    const selected = select(scene, selectedKeys, membership);
    if (selected.length !== selectedKeys.size) return;
    let revision = this.document.revisions.geometry(plate);
    const current = () => !!this.document.read(plate) && this.document.revisions.geometry(plate) === revision;
    return {
      current,
      commit: (edit) => {
        if (!current()) return false;
        const placements = placed(selected, edit);
        if (!placements || !this.document.editParts({ type: "position-parts", from: plate, placements })) return false;
        revision = this.document.revisions.geometry(plate);
        return true;
      },
    };
  }
}
