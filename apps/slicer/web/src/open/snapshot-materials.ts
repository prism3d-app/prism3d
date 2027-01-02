import type { Issue, Projection } from "./plate-input";
import type { Part } from "./plate-snapshot";

interface Instance {
  readonly id: string;
  readonly parts: readonly Part[];
}

function checkSolid(part: Part, slot: number | null, invalid: (slot: number) => boolean): Part | Issue {
  if (slot === null || invalid(slot) || part.paint.some((mark) => invalid(mark.material))) return "material";
  return slot === part.material ? part : { ...part, material: slot };
}

function projectPart(part: Part, slot: number | undefined, plan: Projection, invalid: (slot: number) => boolean) {
  const { features } = plan.limits;
  if (part.kind !== "solid") return features.includes(part.kind) ? part : part.kind;
  if (part.paint.length && !features.includes("paint")) return "paint";
  return checkSolid(part, slot ?? part.material, invalid);
}

/** A 3MF occurrence is an object. Plain bodies are separate leaves of one SDK object.
 * Only replace the solid default. Painted faces and non-model volumes stay intact. */
export function applyAssignments(objects: readonly Instance[], plan: Projection): Instance[] | Issue {
  const slots = new Map(Object.entries(plan.assignments ?? {}));
  const missing = new Set(slots.keys());
  const disconnected = new Set(plan.edits.unassigned);
  const invalid = (value: number) => value < 0 || value >= plan.edits.materials.length || disconnected.has(value);
  const result: Instance[] = [];
  for (const object of objects) {
    const parts: Part[] = [];
    for (const part of object.parts) {
      const id = slots.has(part.id) ? part.id : object.id;
      if (part.kind === "solid") missing.delete(id);
      const next = projectPart(part, slots.get(id), plan, invalid);
      if (typeof next === "string") return next;
      parts.push(next);
    }
    result.push({ id: object.id, parts });
  }
  return missing.size ? "material" : result;
}
