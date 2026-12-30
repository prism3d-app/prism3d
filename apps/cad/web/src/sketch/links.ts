import type { BuildStep, InputOf } from "../build/build-step";
import type { Input } from "../design/fields";
import type { Curve, Profile } from "../engine/engine";
import { RECTANGLE_SIDES } from "./rectangle";

export const LINK_VERSION = 16;

const item = { kind: "item" } as const;
const point = { kind: "choice", from: ["start", "end", "center"], optional: true } as const;
const fields = {
  kind: { kind: "choice", from: ["tangent", "concentric", "touching", "midpoint", "symmetric", "equalRadius"] },
  item,
  target: { kind: "reference", to: ["item"] },
  point,
  targetPoint: point,
  axis: { ...item, optional: true },
  side: { kind: "choice", from: ["left", "right"], optional: true },
} as const;

export const linkField = {
  kind: "list",
  of: { kind: "group", fields },
  optional: true,
  min: 0,
  // Bound redundant requirements on a single sketch just like its internal relations.
  max: 512,
} as const;

export type CheckedLink = InputOf<typeof fields>;
export type SketchLink = {
  readonly kind: CheckedLink["kind"];
  readonly item: string;
  readonly target: CheckedLink["target"];
  readonly point?: (typeof point.from)[number];
  readonly targetPoint?: (typeof point.from)[number];
  readonly axis?: string;
  /** Which side of the directed line contains the centre. */
  readonly side?: "left" | "right";
};

interface Outline {
  readonly shape: string;
  readonly close?: string | undefined;
  readonly rounds?: readonly { readonly id: string }[] | undefined;
  readonly segments?: readonly { readonly id: string; readonly kind?: Curve["kind"] | undefined }[] | undefined;
  readonly construction?: readonly { readonly id: string }[] | undefined;
}

/** Closing lines and inserted rounds have no independently authored geometry. */
function authored({ shape, segments }: Outline) {
  const items = new Map<string, Curve["kind"]>();
  if (shape === "circle") items.set("rim", "circle");
  if (shape === "rectangle") for (const id of RECTANGLE_SIDES) items.set(id, "line");
  for (const { id, kind } of segments ?? []) items.set(id, kind ?? "line");
  return items;
}

function invalidPick(link: CheckedLink, kind: Curve["kind"] | undefined) {
  if (!kind) return "item";
  if (kind === "line" && link.kind === "tangent" && !link.side) return "side";
  if (link.kind !== "tangent" && link.side) return "side";
  return invalidPoint(link, kind);
}

function invalidPoint(link: CheckedLink, kind: Curve["kind"]) {
  if (kind === "line" && (link.kind === "equalRadius" || link.kind === "concentric")) return "item";
  if (kind === "line" && link.point === "center") return "point";
  if (kind === "circle" && link.point && link.point !== "center") return "point";
  return undefined;
}

function invalidOptions(link: CheckedLink, axes: ReadonlySet<string>) {
  const pair = link.kind === "touching" || link.kind === "symmetric";
  if (!!link.point !== (pair || link.kind === "midpoint")) return "point";
  if (!!link.targetPoint !== pair) return "targetPoint";
  if (!!link.axis !== (link.kind === "symmetric")) return "axis";
  return link.axis && !axes.has(link.axis) ? "axis" : undefined;
}

function canMove({ shape, segments }: Outline) {
  if (shape === "circle" || shape === "line") return true;
  return shape === "path" && !segments?.some(({ kind }) => kind === "bezier");
}

export function linkKey(link: CheckedLink | SketchLink) {
  return JSON.stringify([
    link.kind,
    link.item,
    link.point,
    link.target.step,
    link.target.item,
    link.targetPoint,
    link.axis,
    link.side,
  ]);
}

export function invalidLinks(input: Input) {
  // Called after readInput has checked all the versioned fields.
  const outline = input as Input & Outline & { readonly links?: readonly CheckedLink[] };
  if (!outline.links?.length) return undefined;
  if (input["face"] || input["placement"] || !canMove(outline)) return "links";
  const items = authored(outline);
  const axes = new Set(outline.construction?.map(({ id }) => id));
  const seen = new Set<string>();
  for (const [at, link] of outline.links.entries()) {
    const kind = items.get(link.item);
    const field = invalidPick(link, kind) ?? invalidOptions(link, axes);
    if (field) return `links.${at}.${field}`;
    const key = linkKey(link);
    if (seen.has(key)) return `links.${at}.target`;
    seen.add(key);
  }
  return undefined;
}

// Only the build that made a profile can distinguish an authored edge from a generated edge with the same ID.
export type LinkProfile = Profile & { readonly authored?: ReadonlyMap<string, Curve["kind"]> };

export function namedProfile(input: Outline, profile: Profile): LinkProfile {
  const derived = input.shape === "slot" || input.shape === "polygon" || input.close || input.rounds?.length;
  return derived ? { ...profile, authored: authored(input) } : profile;
}

export function withItemNames(step: BuildStep): BuildStep {
  return {
    ...step,
    run(input, site) {
      const built = step.run(input, site);
      // All sketch versions from v2 have a checked shape and, for chains, checked segments.
      return built.sketch ? { sketch: namedProfile(input as Input & Outline, built.sketch) } : built;
    },
  };
}
