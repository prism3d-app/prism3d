import type { Transform, ViewBody } from "@prism3d/shared/viewport";
import { IDENTITY } from "../../../../../shared/web/src/viewport/geometry";
import type { PrintVolume } from "../physical-target/catalog";
import { composePlacement, invertPlacement } from "../placement/affine";
import { type PlateTransformEdit, transformSelection } from "../placement/transform-selection";
import type { ArrangeProposal, FillProposal } from "./arrange-projection";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import { type CopySource, copySession } from "./model-copy";
import { fillSession } from "./model-fill";
import type { PartMembership, PartRef } from "./part-membership";
import { type PartPlacement, partKey } from "./part-placements";
import { drawablePlacement, type PlatePreview } from "./preview";
import type { OrientProposal, TurnProposal } from "./turn-projection";

export type PlacementScene = Extract<PlatePreview, { status: "ready" }>;
type Observed = { readonly plate: EditorPlateId; readonly membership: PartMembership; readonly revision: number };
type Selected = CopySource & { readonly bodies: readonly ViewBody[] };
type ReadTurns = (plate: EditorPlateId, keys: readonly string[]) => Promise<TurnProposal | undefined>;
type ReadOrients = (plate: EditorPlateId, keys: readonly string[]) => Promise<OrientProposal | undefined>;
type ReadArrangement = (
  plate: EditorPlateId,
  keys: readonly string[],
  volume: PrintVolume,
) => Promise<ArrangeProposal | undefined>;
type ReadFill = (
  plate: EditorPlateId,
  keys: readonly string[],
  volume: PrintVolume,
) => Promise<FillProposal | undefined>;
type Correction = { readonly part: PartRef; readonly correction: Transform };
type PartEdit = { readonly part: PartRef; readonly edit: PlateTransformEdit };

const turns = (edits: readonly Correction[]): readonly PartEdit[] =>
  edits.map(({ part, correction }) => ({ part, edit: { type: "turn", correction } }));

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

  constructor(
    private readonly document: EditorDocument,
    private readonly readTurns?: ReadTurns,
    private readonly readOrients?: ReadOrients,
    private readonly readArrangement?: ReadArrangement,
    private readonly readFill?: ReadFill,
  ) {}

  geometryRevision(plate: EditorPlateId) {
    return this.document.revisions.geometry(plate);
  }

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

  #chosen(plate: EditorPlateId, scene: PlacementScene, keys: ReadonlySet<string>) {
    const membership = this.#active(plate, scene);
    const snapshot = this.document.read(plate);
    if (!membership || !snapshot || !keys.size) return;
    const parts = select(scene, keys, membership);
    if (parts.length !== keys.size) return;
    const locks = new Set(snapshot.lockedParts.map(partKey));
    const unlocked = snapshot.locked ? [] : parts.filter(({ part }) => !locks.has(partKey(part)));
    const revision = this.document.revisions.geometry(plate);
    const current = () => {
      const plateNow = this.document.read(plate);
      return (
        !!plateNow &&
        !plateNow.locked &&
        plateNow.membership === membership &&
        plateNow.lockedParts === snapshot.lockedParts &&
        this.document.revisions.geometry(plate) === revision
      );
    };
    if (!unlocked.length) return { status: snapshot.locked ? ("plate-locked" as const) : ("part-locked" as const) };
    return { status: "ready" as const, parts, unlocked, current };
  }

  turn(plate: EditorPlateId, scene: PlacementScene, keys: ReadonlySet<string>) {
    const chosen = this.#chosen(plate, scene, keys);
    if (!chosen) return;
    if (chosen.status !== "ready") return chosen;
    const { unlocked, parts, current } = chosen;
    return {
      status: "ready" as const,
      locked: parts.length - unlocked.length,
      current,
      estimate: async () => {
        if (!current()) return;
        const proposal = await this.readTurns?.(
          plate,
          unlocked.map(({ part }) => partKey(part)),
        );
        if (!proposal || !current()) return;
        return { ...proposal, apply: () => current() && this.#applyEdits(plate, unlocked, turns(proposal.edits)) };
      },
    };
  }

  /** Orient immediately. The same locks as Reduce supports; no estimate is returned. */
  orient(plate: EditorPlateId, scene: PlacementScene, keys: ReadonlySet<string>) {
    const chosen = this.#chosen(plate, scene, keys);
    if (!chosen) return;
    if (chosen.status !== "ready") return chosen;
    const { unlocked, parts, current } = chosen;
    return {
      status: "ready" as const,
      locked: parts.length - unlocked.length,
      current,
      run: async () => {
        if (!current()) return;
        const proposal = await this.readOrients?.(
          plate,
          unlocked.map(({ part }) => partKey(part)),
        );
        if (!proposal || !current()) return;
        const moved = proposal.edits.length;
        if (moved && !this.#applyEdits(plate, unlocked, turns(proposal.edits))) return;
        return { moved, unchanged: proposal.unchanged, unverified: proposal.unverified };
      },
    };
  }

  arrange(plate: EditorPlateId, scene: PlacementScene, selectedKeys: ReadonlySet<string>, volume: PrintVolume) {
    const keys = selectedKeys.size ? selectedKeys : new Set(scene.occurrences.map(({ part }) => partKey(part)));
    const chosen = this.#chosen(plate, scene, keys);
    if (chosen?.status !== "ready") return chosen;
    const { unlocked, parts, current } = chosen;
    return {
      status: "ready" as const,
      locked: parts.length - unlocked.length,
      current,
      run: async (active: () => boolean) => {
        const proposal = await this.readArrangement?.(
          plate,
          unlocked.map(({ part }) => partKey(part)),
          volume,
        );
        if (!proposal || !current() || !active()) return;
        const edits = proposal.edits.map(
          ({ part, deltaMm: [x, y] }): PartEdit => ({
            part,
            edit: { type: "translate", deltaMm: [x, y, 0] },
          }),
        );
        if (edits.length && !this.#applyEdits(plate, unlocked, edits)) return;
        return proposal;
      },
    };
  }

  fill(plate: EditorPlateId, scene: PlacementScene, keys: ReadonlySet<string>, volume: PrintVolume) {
    const chosen = this.#chosen(plate, scene, keys);
    if (chosen?.status !== "ready") return chosen;
    return this.readFill && fillSession(this.document, plate, scene, chosen, volume, this.readFill);
  }

  #applyEdits(plate: EditorPlateId, unlocked: readonly Selected[], edits: readonly PartEdit[]) {
    if (!edits.length) return false;
    const available = new Map(unlocked.map((entry) => [partKey(entry.part), entry]));
    const placements: PartPlacement[] = [];
    for (const { part, edit } of edits) {
      const key = partKey(part);
      const occurrence = available.get(key);
      const placement = occurrence && placed([occurrence], edit)?.[0];
      if (!placement) return false;
      placements.push(placement);
      available.delete(key);
    }
    return this.document.editParts({ type: "position-parts", from: plate, placements });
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
