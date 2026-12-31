import type { PartRef } from "./part-membership";
import { partKey } from "./part-placements";

/** All changes here are occurrence metadata, never geometry or slice input. */
export function changePartLocks(current: readonly PartRef[], parts: readonly PartRef[], locked: boolean) {
  if (!parts.length || (!locked && !current.length)) return current;
  const next = new Map(current.map((part) => [partKey(part), part]));
  for (const part of parts) {
    const key = partKey(part);
    if (locked) next.set(key, part);
    else next.delete(key);
  }
  return next.size === current.length ? current : Array.from(next.values());
}

export function transferPartLock(source: readonly PartRef[], target: readonly PartRef[], part: PartRef) {
  const remaining = changePartLocks(source, [part], false);
  return { remaining, placed: remaining === source ? target : changePartLocks(target, [part], true) };
}
