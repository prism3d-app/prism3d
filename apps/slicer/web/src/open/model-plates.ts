import type { ValidationVolume } from "../physical-target/reference-volume";
import type { RemovePart } from "./edited-membership";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import type { LibraryModel } from "./library";
import { ModelPlacement } from "./model-placement";
import type { ModelRequests } from "./model-requests";
import { changedMembership, type PartMembership, type PartRef } from "./part-membership";
import { acceptsParts, PartSources, type PartStage } from "./part-sources";
import { PlateVolume, volumeRefusal } from "./plate-volume";
import type { PreparedPlate } from "./prepared-plate";
import { usablePreview } from "./preview";
import type { Ready } from "./worker-side";

function project({ sourceNumber: plate, membership }: { sourceNumber: number | null; membership: PartMembership }) {
  return changedMembership(membership) ? { plate, membership } : { plate };
}

function needsEditedExport({ plan, membership }: { plan: unknown; membership: PartMembership }) {
  return Boolean(plan) || changedMembership(membership);
}

/** Reads the same membership for list, viewport and submission admission. */
export class ModelPlates {
  readonly sources: PartSources;
  readonly placement: ModelPlacement;
  readonly volume: PlateVolume;
  #issued = new WeakSet<PartRef>();

  constructor(
    private readonly document: EditorDocument,
    private readonly requests: ModelRequests,
    private readonly ready: () => Ready | undefined,
    signal: AbortSignal,
    accessLost: () => void,
    kernelBase?: string,
  ) {
    this.placement = new ModelPlacement(document);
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

  async items(id: EditorPlateId, offset: number) {
    const selected = this.document.read(id);
    if (!selected) return;
    if (selected.sourceNumber === null && !changedMembership(selected.membership)) return [];
    const reply = await this.requests.page({ type: "items", ...project(selected), offset });
    if (reply?.type !== "items" || this.membership(id) !== selected.membership) return;
    for (const row of reply.rows) if (row.ref) this.#issued.add(row.ref);
    return reply.rows;
  }

  async preview(id: EditorPlateId) {
    const selected = this.document.read(id);
    if (!selected) return;
    const answer = await this.requests.page({ type: "preview", ...project(selected) });
    if (answer?.type !== "preview" || this.membership(id) !== selected.membership) return;
    const result = usablePreview(answer.result);
    this.placement.observe(result, id, selected.membership);
    return { ...answer, result };
  }

  membership(id: EditorPlateId) {
    return this.document.read(id)?.membership;
  }

  stageDiscard() {
    const discard = this.document.stageDiscard();
    if (!discard) return;
    return () => {
      if (!discard()) return false;
      // The worker keeps the primary source; only staged geometry belongs to the draft.
      this.#issued = new WeakSet();
      this.sources.discardRetained();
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

  async prepare(
    id: EditorPlateId,
    cancel?: AbortSignal,
    volume?: ValidationVolume | null,
  ): Promise<PreparedPlate | undefined> {
    if (!this.ready()) return;
    const selected = this.document.read(id);
    const revision = this.document.untilEdited(id);
    if (selected?.sourceNumber == null || !revision) return { status: "unavailable" };
    const check = volume ? this.volume.check(id, volume) : undefined;
    const blocked = check && (await volumeRefusal(check, revision));
    if (!this.ready() || cancel?.aborted) return;
    if (blocked === "outside-volume") return { status: blocked };
    // Native preparation only has the original bytes. Do not submit a stale source after editing.
    if (blocked || needsEditedExport(selected)) return { status: "unsupported" };
    const answer = await this.requests.native(selected.sourceNumber, revision, cancel);
    if (!this.ready() || cancel?.aborted) return;
    return revision.aborted || check?.current() === false ? { status: "unsupported" } : answer;
  }
}
