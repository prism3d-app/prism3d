import type { ValidationVolume } from "../physical-target/reference-volume";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import { unverifiedFit, type VolumeFit } from "./volume-projection";

export type VolumeCheck = {
  readonly input: ValidationVolume | null;
  readonly current: () => boolean;
  readonly result: Promise<VolumeFit | undefined>;
};

/** Share a single in-flight check for a plate's current geometry and input.
 * A no-op history or settings edit need not check the same mesh again. */
export class PlateVolume {
  readonly #latest = new Map<EditorPlateId, VolumeCheck>();

  constructor(
    private readonly document: EditorDocument,
    private readonly read: (plate: EditorPlateId, input: ValidationVolume) => Promise<VolumeFit | undefined>,
  ) {}

  check(plate: EditorPlateId, input: ValidationVolume | null): VolumeCheck {
    const existing = this.#latest.get(plate);
    if (existing?.input === input && existing.current()) return existing;
    const revision = this.document.revisions.geometry(plate);
    const current = (): boolean =>
      this.#latest.get(plate) === answer &&
      this.document.read(plate) !== undefined &&
      this.document.revisions.geometry(plate) === revision;
    const result = input
      ? this.read(plate, input).then((fit) => (current() ? (fit ?? unverifiedFit) : undefined))
      : Promise.resolve(undefined);
    const answer = { input, current, result };
    this.#latest.set(plate, answer);
    return answer;
  }

  /** Both slice paths use the same check while preparing immutable input. */
  async guard<T>(
    plate: EditorPlateId,
    input: ValidationVolume | null | undefined,
    revision: AbortSignal,
    capture: () => Promise<T>,
  ) {
    const check = input === undefined ? undefined : this.check(plate, input);
    const stale = () => revision.aborted || check?.current() === false;
    if (check?.input) {
      const fit = await check.result;
      if (stale()) return "stale" as const;
      if (fit?.outside.length) return "outside-volume" as const;
    }
    const result = await capture();
    return stale() ? ("stale" as const) : result;
  }
}
