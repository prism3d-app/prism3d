import { belongsToOriginal, type PartRef } from "./part-membership";
import { partIndex, samePart } from "./part-placements";
import { CONTROL_BYTES, type Overrides } from "./plate-input";

type VolumeTarget = { readonly part: number; readonly first: number };
type NativeTarget = { readonly index: number; readonly volume?: VolumeTarget };
type Values = Overrides["local"][string];

interface Address {
  readonly ref: PartRef;
  readonly volume?: VolumeTarget;
}

export interface PartSetting extends Address {
  readonly values: Values;
}

export interface ProcessPart extends Address {
  readonly id: string;
}

export type BoundOverrides = Omit<Overrides, "local"> & { readonly local: readonly PartSetting[] };

export function objectId(index: number) {
  return `i${index}`;
}

export function volumeId(index: number, part: number, first: number) {
  return `${objectId(index)}.p${part}.f${first}`;
}

function nativeId({ ref, volume }: Address, plain: boolean) {
  const index = plain ? 0 : ref.index;
  return volume ? volumeId(index, plain ? ref.index : volume.part, volume.first) : objectId(index);
}

// A plain body is one complete leaf of the shared object; a 3MF occurrence is the object itself.
const bodyVolume = Object.freeze({ part: 0, first: 0 });

export function processPart(ref: PartRef, plain: boolean): ProcessPart {
  const address = plain ? { ref, volume: bodyVolume } : { ref };
  return { ...address, id: nativeId(address, plain) };
}

export function sameAddress(a: Address, b: Address) {
  return samePart(a.ref, b.ref) && a.volume?.part === b.volume?.part && a.volume?.first === b.volume?.first;
}

function target(id: string): NativeTarget | undefined {
  const match = /^i(0|[1-9]\d*)(?:\.p(0|[1-9]\d*)\.f(0|[1-9]\d*))?$/.exec(id);
  if (!match) return;
  const index = Number(match[1]);
  if (!partIndex(index)) return;
  if (match[2] === undefined) return { index };
  const part = Number(match[2]);
  const first = Number(match[3]);
  return partIndex(part) && partIndex(first) ? { index, volume: { part, first } } : undefined;
}

function plainRange({ index, volume }: NativeTarget, bodies: number) {
  if (index !== 0 || bodies < 1) return;
  if (!volume) return { start: 0, count: bodies };
  if (volume.part >= bodies || volume.first !== 0) return;
  return { start: volume.part, count: 1, volume: bodyVolume };
}

function partSetting(plate: number, index: number, values: Values, volume?: VolumeTarget): PartSetting {
  return { ref: { source: 0, plate, index }, ...(volume && { volume }), values };
}

type Bindings = { readonly entries: PartSetting[]; remaining: number };

function bindPlain(bindings: Bindings, address: NativeTarget, bodies: number, plate: number, values: Values) {
  const range = plainRange(address, bodies);
  if (!range) return false;
  // The original plain input groups all bodies under i0. On export each body is its own object.
  bindings.remaining -= range.count * (JSON.stringify(values).length + 32);
  if (bindings.remaining < 0) return false;
  for (let body = range.start; body < range.start + range.count; body++) {
    bindings.entries.push(partSetting(plate, body, values, range.volume));
  }
  return true;
}

/** Native IDs describe the original input. Keep occurrence references inside the editable document. */
export function bindOverrides(
  { local, ...profile }: Overrides,
  plate: number | null,
  plainBodies?: number,
): BoundOverrides | undefined {
  const bound: Bindings = { entries: [], remaining: CONTROL_BYTES };
  for (const [id, values] of Object.entries(local)) {
    const address = target(id);
    if (plate === null || !address) return;
    if (plainBodies === undefined) {
      bound.entries.push(partSetting(plate, address.index, values, address.volume));
    } else if (!bindPlain(bound, address, plainBodies, plate, values)) return;
  }
  return { ...profile, local: bound.entries };
}

/** Slice preparation only accepts unmodified source membership. Use source IDs for that boundary. */
export function nativeOverrides(
  { local, ...profile }: BoundOverrides,
  plate: number | null,
  plain: boolean,
): Overrides {
  return {
    ...profile,
    local: Object.fromEntries(
      local.filter(({ ref }) => belongsToOriginal(plate, ref)).map((entry) => [nativeId(entry, plain), entry.values]),
    ),
  };
}
