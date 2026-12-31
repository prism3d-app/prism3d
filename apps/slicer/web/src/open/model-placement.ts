import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import { type PlateTransformEdit, transformSelection } from "../placement/transform-selection";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import type { PartMembership } from "./part-membership";
import { type PartPlacement, partKey } from "./part-placements";
import type { PlatePreview } from "./preview";

type Scene = Extract<PlatePreview, { status: "ready" }>;
type Observed = { readonly plate: EditorPlateId; readonly membership: PartMembership; readonly revision: number };

/** A placement edit may only commit against the still-current geometry it was computed from. */
export class ModelPlacement {
  readonly #scenes = new WeakMap<Scene, Observed>();

  constructor(private readonly document: EditorDocument) {}

  observe(result: PlatePreview, plate: EditorPlateId, membership: PartMembership) {
    if (result.status === "ready")
      this.#scenes.set(result, { plate, membership, revision: this.document.revision(plate) });
  }

  #active(plate: EditorPlateId, scene: Scene) {
    const scope = this.#scenes.get(scene);
    if (scope?.plate !== plate || scope.revision !== this.document.revision(plate)) return;
    return this.document.read(plate)?.membership === scope.membership ? scope.membership : undefined;
  }

  edit(plate: EditorPlateId, scene: Scene, selectedKeys: ReadonlySet<string>, edit: PlateTransformEdit) {
    const membership = this.#active(plate, scene);
    if (!membership) return false;
    const selected = scene.occurrences.filter(({ part }) => selectedKeys.has(partKey(part)));
    if (selected.length !== selectedKeys.size) return false;
    const existing = new Map(membership.placements?.map((entry) => [partKey(entry.part), entry.transform]));
    const result = transformSelection(
      selected.map(({ part, bounds }) => ({ bounds, transform: existing.get(partKey(part)) ?? IDENTITY })),
      edit,
    );
    if (result.status !== "ready") return false;
    const placements: PartPlacement[] = [];
    for (const [index, { part }] of selected.entries()) {
      const transform = result.transforms[index];
      if (!transform) return false;
      placements.push({ part, transform });
    }
    return this.document.editParts({ type: "position-parts", from: plate, placements });
  }
}
