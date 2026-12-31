import { belongsToOriginal, type PartRef } from "./part-membership";
import { partIndex } from "./part-placements";
import { CONTROL_BYTES, type Overrides } from "./plate-input";

type VolumeTarget = { readonly part: number; readonly first: number };
type NativeTarget = { readonly index: number; readonly volume?: VolumeTarget };
type Values = Overrides["local"][string];

export interface PartSetting {
  readonly ref: PartRef;
  readonly volume?: VolumeTarget;
  readonly values: Values;
}

export type BoundOverrides = Omit<Overrides, "local"> & { readonly local: readonly PartSetting[] };

export function objectId(index: number) {
  return `i${index}`;
}

export function volumeId(index: number, part: number, first: number) {
  return `${objectId(index)}.p${part}.f${first}`;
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
  return { start: volume.part, count: 1, volume: { part: 0, first: 0 } };
}

/** Native IDs describe the original input. Keep occurrence references inside the editable document. */
export function bindOverrides(
  { local, ...profile }: Overrides,
  plate: number | null,
  plainBodies?: number,
): BoundOverrides | undefined {
  const bound: PartSetting[] = [];
  let remaining = CONTROL_BYTES;
  for (const [id, values] of Object.entries(local)) {
    const address = target(id);
    if (plate === null || !address) return;
    const { index, volume } = address;
    if (plainBodies === undefined) {
      bound.push({ ref: { source: 0, plate, index }, ...(volume && { volume }), values });
      continue;
    }
    // The original plain input groups all bodies under i0. On export each body is its own object.
    const range = plainRange(address, plainBodies);
    if (!range) return;
    remaining -= range.count * (JSON.stringify(values).length + 32);
    if (remaining < 0) return;
    for (let body = range.start; body < range.start + range.count; body++) {
      bound.push({ ref: { source: 0, plate, index: body }, ...(range.volume && { volume: range.volume }), values });
    }
  }
  return { ...profile, local: bound };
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
      local
        .filter(({ ref }) => belongsToOriginal(plate, ref))
        .map(({ ref, volume, values }) => {
          const index = plain ? 0 : ref.index;
          const id = volume ? volumeId(index, plain ? ref.index : volume.part, volume.first) : objectId(index);
          return [id, values];
        }),
    ),
  };
}
