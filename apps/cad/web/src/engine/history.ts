import type { EvolutionData, OcctKernel, ShapeHandle } from "occt-wasm";
import { type FaceName, faceNameOf } from "../design/names";
import type { Body } from "./engine";

/** A shape with the names of its faces, in the order the kernel lists them. */
export interface Named {
  readonly shape: ShapeHandle;
  readonly names: readonly (readonly FaceName[])[];
  /** A result descended from neutral geometry can contain faces with no persistent name. */
  readonly allowsUnnamed?: boolean | undefined;
}

/** A transferred solid is owned by `hold`, including when it refuses to keep the shape. */
export function ownSolids(
  kernel: Pick<OcctKernel, "getSubShapes" | "subShapesIndexed" | "release">,
  { shape, names, allowsUnnamed }: Named,
  hold: (named: Named) => Body,
  release: (body: Body) => void,
) {
  const solids = kernel.getSubShapes(shape, "solid");
  const bodies: Body[] = [];
  let claimed = 0;
  try {
    for (const solid of solids) {
      const places = kernel.subShapesIndexed(shape, solid, "face");
      const named = { shape: solid, names: places.map((place) => names[place] ?? []), allowsUnnamed };
      claimed++;
      bodies.push(hold(named));
    }
    return bodies;
  } catch (error) {
    for (const body of bodies) release(body);
    for (const solid of solids.slice(claimed)) kernel.release(solid);
    throw error;
  }
}

/** How the kernel marks a face in its lists. */
const FACE = 4;

/** What became of one face or edge of an input. */
interface Became {
  readonly input: number;
  readonly from: number;
  /** The faces of the result. */
  readonly faces: readonly number[];
}

/** The kernel's lists hold groups of: input, place in it, count, then the kind and place of each result. */
export function* groups(list: readonly number[]): Generator<Became> {
  for (let at = 0; at < list.length; ) {
    const [input = 0, from = 0, count = 0] = list.slice(at, at + 3);
    const results = list.slice(at + 3, at + 3 + count * 2);
    yield { input, from, faces: results.filter((_, place) => place % 2 === 1 && results[place - 1] === FACE) };
    at += 3 + count * 2;
  }
}

/** Follow the names of the inputs' faces into the result. Faces that are new have none yet. */
export function followed(kernel: OcctKernel, inputs: readonly Named[], history: EvolutionData): FaceName[][] {
  const names = Array.from({ length: history.resultCounts[0] ?? 0 }, () => new Set<FaceName>());
  const carry = (from: readonly FaceName[] = [], to: number) => {
    for (const name of from) names[to]?.add(name);
  };
  for (const { shape, names: before } of inputs) {
    // A face that did not change is not in the history. It is -1 here when it did.
    for (const [from, to] of kernel.subShapesIndexed(history.result, shape, "face").entries()) carry(before[from], to);
  }
  for (const { input, from, faces } of groups(history.modifiedIndexed)) {
    for (const to of faces) carry(inputs[input]?.names[from], to);
  }
  return names.map((face) => [...face].sort());
}

export function roundedNames(
  kernel: OcctKernel,
  step: string,
  input: Named,
  history: EvolutionData,
  items: ReadonlyMap<number | undefined, string>,
) {
  const names = followed(kernel, [input], history);
  for (const { from, faces } of groups(history.edgeGeneratedIndexed)) {
    const item = items.get(from);
    if (item !== undefined) for (const place of faces) names[place]?.push(faceNameOf(step, "round", item));
  }
  // An untracked result on a neutral body may be an existing imported face, not a new blend.
  return input.allowsUnnamed ? names : names.map((face) => (face.length ? face : [faceNameOf(step, "blend")]));
}
