import type { ValidationVolume } from "../physical-target/reference-volume";
import type { EditorDocument, EditorPlateId } from "./editor-document";
import { unverifiedFit, type VolumeFit } from "./volume-projection";

export type VolumeCheck = {
  readonly input: ValidationVolume | null;
  readonly current: () => boolean;
  readonly result: Promise<VolumeFit | undefined>;
};

export async function volumeRefusal(check: VolumeCheck, revision: AbortSignal) {
  const fit = await check.result;
  if (revision.aborted || !check.current()) return "stale";
  return fit?.outside.length ? "outside-volume" : undefined;
}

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
}
