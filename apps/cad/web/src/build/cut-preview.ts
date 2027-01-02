import type { ResultBody } from "@prism3d/shared/cad/result";
import { isRecord } from "@prism3d/shared/cad/shape";
import type { Design, Step } from "../design/design";
import { type Body, type Engine, EngineFailure, type Profile } from "../engine/engine";
import { type CutInput, extrudeStep, fixedExtent, previewStep, readCutInput } from "./extrude";
import { type CutRefusal, cutRemainder, cutTool, type FixedExtent } from "./extrusion-solid";
import { NOTHING, type Shapes } from "./site";

export type CutPreviewRefused = { readonly status: "refused"; readonly reason: CutRefusal | "unavailable" };
export const CUT_UNAVAILABLE = { status: "refused", reason: "unavailable" } as const satisfies CutPreviewRefused;

interface CutSite {
  readonly input: CutInput;
  readonly original: Body;
  readonly profile: Profile;
}

type SavedCutSite = CutSite & Pick<Step, "version">;

function cutSite(input: CutInput, shapes: Shapes): CutSite | undefined {
  const original = shapes.bodies.get(input.target.body);
  const profile = shapes.sketches.get(input.profile.step);
  return original && profile ? { input, original, profile } : undefined;
}

/** Keep only the geometry a reopened cut uses, even if an abandoned rebuild replaces its input layer. */
export function cutSites(steps: readonly Step[], layers: readonly { readonly after: Shapes }[]) {
  const sites = new Map<string, SavedCutSite>();
  const enabled = layers[Symbol.iterator]();
  let before = NOTHING;
  for (const step of steps) {
    const input = step.type === extrudeStep.type && readCutInput(step.input, step.version);
    const site = input && cutSite(input, before);
    if (site) sites.set(step.id, { ...site, version: step.version });
    if (step.enabled) before = enabled.next().value?.after ?? NOTHING;
  }
  return sites;
}

function editedCutSite(site: SavedCutSite, given: unknown) {
  // A two-sided draft can preview an explicit upgrade; other edits keep the saved schema.
  const upgrading = isRecord(given) && given["oppositeDistance"] !== undefined;
  const input = readCutInput(given, upgrading ? undefined : site.version);
  if (!input || site.input.target.body !== input.target.body || site.input.profile.step !== input.profile.step)
    return undefined;
  return { ...site, input };
}

export function cutPreviewSite(
  shown: Shapes,
  sites: ReadonlyMap<string, SavedCutSite>,
  given: unknown,
  editing: unknown,
) {
  if (editing === undefined) {
    const input = readCutInput(given);
    return input && cutSite(input, shown);
  }
  const site = typeof editing === "string" && sites.get(editing);
  return site ? editedCutSite(site, given) : undefined;
}

export function drawCut(
  engine: Engine,
  design: Design,
  { input, original, profile }: CutSite,
  tolerance: number,
): { readonly status: "ready"; readonly bodies: readonly ResultBody[] } | CutPreviewRefused {
  const end = "end" in input ? input.end : fixedExtent(design, input);
  if (end === undefined) return CUT_UNAVAILABLE;
  return drawCutExtent(engine, previewStep(design), original, profile, end, input.reverse, tolerance);
}

export function drawCutExtent(
  engine: Engine,
  step: string,
  original: Body,
  profile: Profile,
  end: FixedExtent | "through",
  reverse: boolean | undefined,
  tolerance: number,
): { readonly status: "ready"; readonly bodies: readonly ResultBody[] } | CutPreviewRefused {
  const temporary: Body[] = [];
  try {
    const tool = cutTool(engine, step, profile, original, end, reverse);
    if (typeof tool === "string") return { status: "refused", reason: tool };
    return drawRemoval(engine, original, tool, step, tolerance, temporary);
  } catch (error) {
    if (!(error instanceof EngineFailure) || error.reason !== "impossible") throw error;
    return CUT_UNAVAILABLE;
  } finally {
    for (const body of temporary) engine.release(body);
  }
}

function drawRemoval(engine: Engine, original: Body, tool: Body, step: string, tolerance: number, temporary: Body[]) {
  temporary.push(tool);
  const difference = engine.combine("cut", original, tool);
  for (const body of difference) temporary.push(body);
  const result = cutRemainder(engine, original, difference);
  if (typeof result === "string") return { status: "refused", reason: result } as const;

  const removed = engine.combine("keep", original, tool);
  for (const body of removed) temporary.push(body);
  if (!removed.length) return CUT_UNAVAILABLE;
  const bodies = [original, ...removed].map((body, at) => ({
    id: `${step}/${at + 1}`,
    mesh: engine.draw(body, tolerance).mesh,
  }));
  return { status: "ready", bodies } as const;
}
