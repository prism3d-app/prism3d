import { SPEED_SLOTS, type SpeedBand } from "./format";

function slotFor(rate: number, low: number, high: number) {
  if (high === low) return 0;
  return Math.min(SPEED_SLOTS.length - 1, Math.floor(((rate - low) / (high - low)) * SPEED_SLOTS.length));
}

/** Use a fixed palette over the whole file's feed extent. Report only occupied intervals. */
export function speedBands(rates: Float64Array) {
  let low = Infinity;
  let high = 0;
  for (const rate of rates) {
    low = Math.min(low, rate);
    high = Math.max(high, rate);
  }
  const slots = new Uint8Array(rates.length);
  const ranges = new Map<number, { low: number; high: number }>();
  for (const [index, rate] of rates.entries()) {
    const slot = slotFor(rate, low, high);
    slots[index] = slot;
    const range = ranges.get(slot);
    if (range) {
      range.low = Math.min(range.low, rate);
      range.high = Math.max(range.high, rate);
    } else ranges.set(slot, { low: rate, high: rate });
  }
  const bands: SpeedBand[] = SPEED_SLOTS.flatMap((slot) => {
    const range = ranges.get(slot);
    return range ? [{ slot, ...range }] : [];
  });
  return { bands, slots };
}
