import type { Design, Step } from "../../design/design";
import { parameterValues } from "../../design/formula/parameters";
import type { Curve } from "../../engine/engine";
import { type SketchInput, sketchAncestors, sketchInputOf, sketchProfiles } from "../../sketch/sketch";

/** Draw the same named reference geometry the solver uses, not the earlier step's seed. */
export function moveReferences(design: Design, source: SketchInput) {
  const targets = source.links?.map(({ target }) => target);
  if (!targets?.length) return [];
  const params = parameterValues(design.parameters);
  const earlier = sketchAncestors(
    targets.map((target) => target.step),
    design.steps,
  );
  if (!earlier || !params.ok) return [];
  const profiles = sketchProfiles(earlier, design, params.values);
  const curves = new Set<Curve>();
  for (const { step, item } of targets) {
    const curve = profiles.get(step)?.curves.find((curve) => curve.item === item);
    if (curve) curves.add(curve);
  }
  return [...curves];
}

/** A valid move here can still pull a later linked sketch off the end of its tangent. */
function followers(design: Design, source: Step) {
  const changed = new Set([source.id]);
  const affected: Step[] = [];
  for (const step of design.steps) {
    if (!step.enabled || !step.input["links"]) continue;
    const input = sketchInputOf(step);
    if (!input?.links?.some(({ target }) => changed.has(target.step))) continue;
    changed.add(step.id);
    affected.push(step);
  }
  return affected;
}

/** A draft's original design is immutable. Only replay the affected outlines while dragging. */
function checkFollowers(design: Design, source: Step) {
  const affected = followers(design, source);
  if (!affected.length) return undefined;
  const params = parameterValues(design.parameters);
  if (!params.ok) return undefined;
  const inputs = sketchAncestors(
    affected.map((step) => step.id),
    design.steps,
  );
  if (!inputs) return undefined;
  const original = sketchProfiles(inputs, design, params.values);
  const working = affected.filter((step) => original.has(step.id));
  return (changed: SketchInput) => {
    const candidate = new Map(inputs).set(source.id, changed);
    const profiles = sketchProfiles(candidate, design, params.values);
    return working.find((step) => !profiles.has(step.id));
  };
}

type Check = ReturnType<typeof checkFollowers>;
const checks = new WeakMap<Design, { source: Step; check: Check }>();

export function moveConflict(design: Design, source: Step | undefined, changed: SketchInput) {
  if (!source) return undefined;
  const cached = checks.get(design);
  if (cached?.source === source) return cached.check?.(changed);
  const check = checkFollowers(design, source);
  checks.set(design, { source, check });
  return check?.(changed);
}
