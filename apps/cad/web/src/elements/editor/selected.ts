import type { DrawStore } from "../../open/drawing";
import type { Shown } from "../../open/worker-side";
import { namesOf } from "../../select/names";
import type { Picked } from "../../select/parts";
import { namedBodies } from "./bodies";

/** Longer lists end with how many more there are. */
const NAMED = 3;

const several = { face: "faces", edge: "edges", corner: "corners" } as const;

/** Such as "2 faces, 1 edge". */
function countOf(picked: readonly Picked[]) {
  return (["face", "edge", "corner"] as const)
    .map((kind) => ({ kind, count: picked.filter((part) => part.kind === kind).length }))
    .filter(({ count }) => count > 0)
    .map(({ kind, count }) => `${count} ${count === 1 ? kind : several[kind]}`)
    .join(", ");
}

/** What the status bar says of the parts that are selected and the one pointed at. */
export function selectionText(shown: Shown, { selection }: DrawStore) {
  const { models, picked, pointed } = selection;
  const bodies = new Map(namedBodies(shown).map(({ id, name }) => [id, name]));
  const bodyOf = ({ body }: Picked) => bodies.get(body) ?? "";
  const nameOf = ({ body, kind, index }: Picked) => {
    const parts = models.find(({ id }) => id === body)?.parts;
    return (parts && namesOf(parts)[kind][index]) ?? "";
  };
  const fullName = (part: Picked) => `${nameOf(part)}, ${bodyOf(part)}`;
  const pointing = pointed ? [`Pointing at ${fullName(pointed)}`] : [];
  const [first, ...others] = picked;
  if (!first) return { title: "Nothing selected", details: pointing };
  if (!others.length) return { title: fullName(first), details: [countOf(picked), ...pointing] };
  const isOneBody = others.every(({ body }) => body === first.body);
  const named = picked.slice(0, NAMED).map(isOneBody ? nameOf : fullName);
  const more = picked.length > NAMED ? [`${picked.length - NAMED} more`] : [];
  return {
    title: countOf(picked),
    details: [[...named, ...more].join(isOneBody ? ", " : "; "), ...(isOneBody ? [bodyOf(first)] : []), ...pointing],
  };
}
