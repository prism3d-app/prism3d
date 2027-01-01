import type { EditorPlateId } from "../open/editor-document";
import { engineVolume, referenceVolume } from "../physical-target/reference-volume";
import type { SettingQuery } from "../settings/intent";
import { rejectSetting } from "../settings/review";
import type { Profile } from "./wire";

export function profileVolume(profile: Profile | undefined) {
  if (!profile) return referenceVolume;
  const { maker, model, nozzle_microns } = profile.target;
  return engineVolume(model, nozzle_microns, maker);
}

/** Compare what reaches the slicer, not catalog object identity or preview capabilities. */
export function profileKey(profile: Profile) {
  const { server, version, target, settings } = profile;
  const { printer, process, filaments, overrides } = settings.profiles;
  return JSON.stringify([
    server,
    version,
    target.maker,
    target.model,
    target.nozzle_microns,
    printer,
    process,
    filaments,
    Object.keys(overrides)
      .sort()
      .map((key) => [key, overrides[key]]),
  ]);
}

/** One job's native profile selection, independent of a workshop preference. */
export class Choices {
  #entries: readonly Profile[] = [];
  #chosen: string | undefined;

  get entries() {
    return this.#entries;
  }

  get selected() {
    if (this.#chosen !== undefined) return this.#entries.find((profile) => profileKey(profile) === this.#chosen);
    return this.#entries.length === 1 ? this.#entries[0] : undefined;
  }

  get selectedKey() {
    const profile = this.selected;
    return profile && profileKey(profile);
  }

  /** The current endpoint offers complete native tuples, not a schema of editable strings. */
  review(plate: EditorPlateId, expected: Profile, signal?: AbortSignal) {
    const profile = this.selected;
    if (!profile) return { status: "refused", reason: "unavailable" } as const;
    const key = profileKey(expected);
    const current = () => !signal?.aborted && this.selectedKey === key;
    if (!current()) return { status: "refused", reason: "selection" } as const;
    return {
      status: "ready",
      location: "server",
      plate,
      profile: structuredClone(profile),
      fields: [],
      current,
      resolve: (query: SettingQuery) => rejectSetting(query, current() ? "unsupported" : "stale"),
    } as const;
  }

  replace(entries: readonly Profile[]) {
    this.#entries = entries;
  }

  reset() {
    this.#entries = [];
    this.#chosen = undefined;
  }

  choose(index: number) {
    const offer = this.#entries[index];
    this.#chosen = offer && profileKey(offer);
  }
}
