import type { Issue, Projection } from "./plate-input";
import type { Part } from "./plate-snapshot";

interface Instance {
  readonly id: string;
  readonly parts: readonly Part[];
}

function checked(part: Part, slot: number | null, plan: Projection, disconnected: ReadonlySet<number>): Part | Issue {
  const { features } = plan.limits;
  if (part.kind !== "solid") return features.includes(part.kind) ? part : part.kind;
  if (part.paint.length && !features.includes("paint")) return "paint";
  const invalid = (value: number) => value < 0 || value >= plan.edits.materials.length || disconnected.has(value);
  if (slot === null || invalid(slot) || part.paint.some((mark) => invalid(mark.material))) return "material";
  return slot === part.material ? part : { ...part, material: slot };
}

/** A 3MF occurrence is an object. Plain bodies are separate leaves of one SDK object.
 * Only replace the solid default. Painted faces and non-model volumes stay intact. */
export function applyAssignments(objects: readonly Instance[], plan: Projection): Instance[] | Issue {
  const slots = new Map(Object.entries(plan.assignments ?? {}));
  const missing = new Set(slots.keys());
  const disconnected = new Set(plan.edits.unassigned);
  const result: Instance[] = [];
  for (const object of objects) {
    const parts: Part[] = [];
    for (const part of object.parts) {
      const id = slots.has(part.id) ? part.id : object.id;
      if (part.kind === "solid") missing.delete(id);
      const next = checked(part, slots.get(id) ?? part.material, plan, disconnected);
      if (typeof next === "string") return next;
      parts.push(next);
    }
    result.push({ id: object.id, parts });
  }
  return missing.size ? "material" : result;
}
