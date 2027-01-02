import type { PrintVolume } from "../physical-target/catalog";
import type { ValidationVolume } from "../physical-target/reference-volume";
import type { RemovePart } from "./edited-membership";
import type { EditorDocument, EditorPlateId, Plate } from "./editor-document";
import { activeDraft } from "./editor-draft";
import type { LibraryModel } from "./library";
import { overflowOffers } from "./model-overflow";
import { ModelPlacement } from "./model-placement";
import type { ModelRequests } from "./model-requests";
import {
  belongsToOriginal,
  changedMembership,
  containsPart,
  type PartMembership,
  type PartRef,
} from "./part-membership";
import { processPart } from "./part-plan";
import { acceptsParts, PartSources, type PartStage } from "./part-sources";
import type { Projection } from "./plate-input";
import { PlateVolume } from "./plate-volume";
import type { PreparedPlate } from "./prepared-plate";
import { usablePreview } from "./preview";
import type { OrientProposal, TurnProposal } from "./turn-projection";
import type { Ready } from "./worker-side";

type PlacementRead =
  | { type: "turn" | "orient"; keys: readonly string[] }
  | { type: "arrange"; keys: readonly string[]; volume: PrintVolume; incoming?: true }
  | { type: "fill"; keys: readonly string[]; volume: PrintVolume };

function project({ sourceNumber: plate, membership }: { sourceNumber: number | null; membership: PartMembership }) {
  return changedMembership(membership) ? { plate, membership } : { plate };
}

function prepared(answer: PreparedPlate | "stale" | "outside-volume" | undefined): PreparedPlate | undefined {
  if (answer === "stale") return { status: "unsupported" };
  return typeof answer === "string" ? { status: answer } : answer;
}

/** Reads the same membership for list, viewport and submission admission. */
export class ModelPlates {
  readonly sources: PartSources;
  readonly placement: ModelPlacement;
  readonly volume: PlateVolume;
  #issued = new WeakSet<PartRef>();
  #scanning = false;

  constructor(
    private readonly document: EditorDocument,
    private readonly requests: ModelRequests,
    private readonly ready: () => Ready | undefined,
    signal: AbortSignal,
    accessLost: () => void,
    kernelBase?: string,
  ) {
    this.placement = new ModelPlacement(document, this.#turn, this.#orient, this.#arrange, this.#fill);
    this.volume = new PlateVolume(document, async (id, { volume }) => {
      const selected = document.read(id);
      if (!selected) return;
      const reply = await requests.page({ type: "fit", ...project(selected), volume });
      return reply?.type === "fit" ? reply.result : undefined;
    });
    this.sources = new PartSources(
      document,
      signal,
      async ({ id, name, file }) => {
        const answer = await requests.page({
          type: "load-parts",
          source: id,
          name,
          file,
          ...(kernelBase && { kernelBase }),
        });
        return answer?.type === "load-parts" ? answer.result : undefined;
      },
      (source) => {
        void requests.page({ type: "discard-parts", source });
      },
      accessLost,
    );
  }

  #ask = async (plate: EditorPlateId | Plate, read: PlacementRead) => {
    const selected = typeof plate === "string" ? this.document.read(plate) : plate;
    if (!selected || this.#scanning) return;
    this.#scanning = true;
    try {
      return await this.requests.page({ ...read, ...project(selected) });
    } finally {
      this.#scanning = false;
    }
  };

  #turn = async (id: EditorPlateId, keys: readonly string[]): Promise<TurnProposal | undefined> => {
    const reply = await this.#ask(id, { type: "turn", keys });
    return reply?.type === "turn" ? reply.result : undefined;
  };

  #orient = async (id: EditorPlateId, keys: readonly string[]): Promise<OrientProposal | undefined> => {
    const reply = await this.#ask(id, { type: "orient", keys });
    return reply?.type === "orient" ? reply.result : undefined;
  };

  #arrange = async (id: EditorPlateId, keys: readonly string[], volume: PrintVolume) => {
    const reply = await this.#ask(id, { type: "arrange", keys, volume });
    return reply?.type === "arrange" ? reply.result : undefined;
  };

  #fill = async (id: EditorPlateId, keys: readonly string[], volume: PrintVolume) => {
    const reply = await this.#ask(id, { type: "fill", keys, volume });
    return reply?.type === "fill" ? reply.result : undefined;
  };

  overflow(
    from: EditorPlateId,
    parts: readonly PartRef[],
    destinations: readonly EditorPlateId[],
    volume: PrintVolume,
    cancel: AbortSignal,
  ) {
    const candidates = destinations.filter((plate) => plate !== from && this.accepts(plate));
    return overflowOffers(this.document, from, parts, candidates, cancel, async (plate, keys) => {
      const reply = await this.#ask(plate, { type: "arrange", keys, volume, incoming: true });
      return reply?.type === "arrange" ? reply.result : undefined;
    });
  }

  async items(id: EditorPlateId, offset: number) {
    const selected = this.document.read(id);
    if (!selected) return;
    if (selected.sourceNumber === null && !changedMembership(selected.membership)) return [];
    const reply = await this.requests.page({ type: "items", ...project(selected), offset });
    if (reply?.type !== "items" || this.membership(id) !== selected.membership) return;
    for (const row of reply.rows) if (row.ref) this.#issued.add(Object.freeze(row.ref));
    return reply.rows;
  }

  async preview(id: EditorPlateId) {
    const selected = this.document.read(id);
    if (!selected) return;
    const answer = await this.requests.page({ type: "preview", ...project(selected) });
    if (answer?.type !== "preview" || this.membership(id) !== selected.membership) return;
    const result = usablePreview(answer.result);
    if (result.status === "ready") for (const { part } of result.occurrences) this.#issued.add(Object.freeze(part));
    this.placement.observe(result, id, selected.membership);
    return { ...answer, result };
  }

  membership(id: EditorPlateId) {
    return this.document.read(id)?.membership;
  }

  processTarget(plate: EditorPlateId, ref: PartRef) {
    const entry = this.document.read(plate);
    if (!entry || !this.#issued.has(ref) || !belongsToOriginal(entry.sourceNumber, ref) || !containsPart(entry, ref))
      return;
    return processPart(ref, this.document.plainSource);
  }

  lockedParts(id: EditorPlateId): readonly PartRef[] {
    return this.document.read(id)?.lockedParts ?? [];
  }

  setPartLock(id: EditorPlateId, parts: readonly PartRef[], locked: boolean) {
    return parts.every((part) => this.#issued.has(part)) && this.document.setPartLock(id, parts, locked);
  }

  stageDiscard() {
    const discard = this.document.stageDiscard();
    if (!discard) return;
    return () => {
      if (!discard()) return false;
      this.#issued = new WeakSet();
      this.sources.discardRetained(this.document.snapshot());
      return true;
    };
  }

  accepts(id: EditorPlateId) {
    const plate = this.document.read(id);
    return !!plate && acceptsParts(this.ready(), plate.sourceNumber);
  }

  stage(id: EditorPlateId, source: File | LibraryModel, cancel: AbortSignal): Promise<PartStage> {
    return this.accepts(id) ? this.sources.stage(id, source, cancel) : Promise.resolve({ status: "unplaced" } as const);
  }

  edit(edit: RemovePart) {
    if (!this.#issued.has(edit.part)) return false;
    return this.document.editParts(edit);
  }

  beginMove(from: EditorPlateId, part: PartRef) {
    if (!this.#issued.has(part)) return;
    const stage = this.document.beginMove(from, part);
    return (to: EditorPlateId | null) => (to === null || this.accepts(to) ? stage(to) : undefined);
  }

  // A fixed server profile can only prepare the unedited source.
  #supportsNative(plate: Plate) {
    return (
      !plate.plan &&
      !plate.filaments &&
      !activeDraft(plate, this.document.draftProcess) &&
      !changedMembership(plate.membership)
    );
  }

  async prepare(
    id: EditorPlateId,
    cancel?: AbortSignal,
    volume?: ValidationVolume | null,
  ): Promise<PreparedPlate | undefined> {
    if (!this.ready()) return;
    const selected = this.document.read(id);
    const revision = this.document.untilEdited(id);
    if (selected?.sourceNumber == null || !revision) return { status: "unavailable" };
    const plate = selected.sourceNumber;
    const answer = await this.volume.guard(id, volume, revision, async () => {
      if (!this.#supportsNative(selected)) return { status: "unsupported" as const };
      return this.requests.native(plate, revision, cancel);
    });
    if (!this.ready() || cancel?.aborted) return;
    return prepared(answer);
  }

  capture = (editorPlate: EditorPlateId, plan: Projection, signal: AbortSignal, volume?: ValidationVolume | null) =>
    this.volume.guard(editorPlate, volume, signal, async () => {
      const selected = this.document.read(editorPlate);
      if (selected?.sourceNumber == null) return "geometry";
      const { added, excluded, placements } = selected.membership;
      // Placement corrections preserve the original IDs. A changed set of occurrences needs rebinding first.
      if (added.length || excluded.length) return "geometry";
      const plate = selected.sourceNumber;
      const reply = await this.requests.prepare(
        { type: "snapshot", plate, editorPlate, plan, ...(placements && { placements }) },
        signal,
      );
      return reply?.type === "snapshot" ? reply.result : undefined;
    });
}
