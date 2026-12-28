import type { FaceForm } from "../engine/engine";
import type { PartKind, Parts } from "./parts";

const sides = [
  ["left", "right"],
  ["front", "back"],
  ["bottom", "top"],
] as const;
type Side = (typeof sides)[number][number];
/** The order people say them in: the front top edge, the front left top corner. */
const SAID: readonly Side[] = ["front", "back", "left", "right", "top", "bottom"];

/** How far a face can lean, as a part of its normal, and still be the front or the top. */
const UPRIGHT = 1 - 1e-6;

const others = { hole: "hole wall", round: "round face", curved: "curved face" } as const;

function sideOf(form: FaceForm | undefined): Side | undefined {
  if (form?.kind !== "flat") return undefined;
  const axis = form.normal.findIndex((part) => Math.abs(part) > UPRIGHT);
  return sides[axis]?.[(form.normal[axis] ?? 0) > 0 ? 1 : 0];
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Names that come up again get a number from the second on. */
function numbered(names: readonly string[], order: readonly number[]) {
  const seen = new Map<string, number>();
  const all = [...names];
  for (const at of order) {
    const name = names[at] ?? "";
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    all[at] = capital(count > 1 ? `${name} ${count}` : name);
  }
  return all;
}

/** How far out each face is on the side it looks at. */
const outward = ({ topology: { faces }, forms }: Parts) =>
  faces.map(({ centre }, at) => {
    const form = forms[at];
    return form?.kind === "flat" ? form.normal.reduce((sum, part, axis) => sum + part * (centre[axis] ?? 0), 0) : 0;
  });

/** The outermost first, because that is the one people mean by the top. */
const outermost = (out: readonly number[]) => out.map((_, at) => at).sort((a, b) => (out[b] ?? 0) - (out[a] ?? 0));

function faceNames(forms: Parts["forms"], out: readonly number[]) {
  const names = forms.map((form) => {
    const side = sideOf(form);
    if (side) return `${side} face`;
    return form.kind === "flat" ? "sloped face" : others[form.kind];
  });
  return numbered(names, outermost(out));
}

/** Named after the sides that meet there, and a hole after its rim. */
function meetingNames(
  forms: Parts["forms"],
  out: readonly number[],
  met: readonly { readonly faces: readonly number[] }[],
  what: string,
) {
  const names = met.map(({ faces }) => {
    const all = new Set(faces.flatMap((face) => sideOf(forms[face]) ?? []));
    const said = SAID.filter((side) => all.has(side));
    const rim = faces.some((face) => forms[face]?.kind === "hole") ? ["hole"] : [];
    return [...said, ...rim, what].join(" ");
  });
  return numbered(names, outermost(met.map(({ faces }) => faces.reduce((sum, face) => sum + (out[face] ?? 0), 0))));
}

type Names = Readonly<Record<Exclude<PartKind, "body">, readonly string[]>>;
const known = new WeakMap<Parts, Names>();

/** What to call the faces, edges and corners of a body, by how it lies in the standard views. No two are the same. */
export function namesOf(parts: Parts): Names {
  const before = known.get(parts);
  if (before) return before;
  const { topology, forms } = parts;
  const out = outward(parts);
  const names = {
    face: faceNames(forms, out),
    edge: meetingNames(forms, out, topology.edges, "edge"),
    corner: meetingNames(forms, out, topology.corners, "corner"),
  };
  known.set(parts, names);
  return names;
}
