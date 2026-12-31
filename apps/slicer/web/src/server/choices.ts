import { engineVolume, referenceVolume } from "../physical-target/reference-volume";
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
