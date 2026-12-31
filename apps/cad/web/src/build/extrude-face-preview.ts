import type { ResultBody } from "@prism3d/shared/cad/result";
import type { Design } from "../design/design";
import { leaves } from "../design/fields";
import { readReference } from "../design/references";
import { readStepInput } from "../design/step-types";
import type { Body, Engine } from "../engine/engine";
import type { BuiltBody } from "./builder";
import { drawCutExtent } from "./cut-preview";
import { faceExtrusionStep, previewStep } from "./extrude";
import { type CutRefusal, extrusionSolid } from "./extrusion-solid";
import { depthToFace, type FaceExtrudeInput } from "./face-end";
import { type Failure, failureOf } from "./failure";
import { NOTHING, type Shapes, StepSite } from "./site";

export type FacePreviewRefusal =
  CutRefusal | "unavailable" | "missing" | "ambiguous" | Extract<Failure, { reason: "extrude-end-face" }>["problem"];

export type BuiltFacePreview =
  | { readonly status: "ready"; readonly depth: number; readonly bodies: readonly ResultBody[] }
  | { readonly status: "refused"; readonly reason: FacePreviewRefusal };

export type FacePreviewRequest =
  | { readonly kind: "prepare"; readonly editing?: string | undefined }
  | { readonly kind: "preview"; readonly input: FaceExtrudeInput; readonly editing?: string | undefined };

export type BuiltFaceReply =
  | { readonly kind: "prepare"; readonly bodies: readonly BuiltBody[] }
  | { readonly kind: "preview"; readonly result: BuiltFacePreview };

export function extrusionSites(design: Design, layers: readonly { readonly id: string; readonly after: Shapes }[]) {
  const editable = new Set(
    design.steps
      .filter((step) => step.type === faceExtrusionStep.type && step.input["oppositeDistance"] === undefined)
      .map(({ id }) => id),
  );
  return new Map(layers.flatMap(({ id }, at) => (editable.has(id) ? [[id, layers[at - 1]?.after ?? NOTHING]] : [])));
}

const refused = (reason: FacePreviewRefusal) => ({ status: "refused", reason }) as const;

function refusal(failure: Failure) {
  switch (failure.reason) {
    case "extrude-end-face":
      return refused(failure.problem);
    case "missing":
    case "ambiguous":
      return refused(failure.reason);
    default:
      return refused("unavailable");
  }
}

function faceInput(input: unknown) {
  const read = readStepInput(faceExtrusionStep, input);
  if (!read.ok || read.value["end"] !== "face") return undefined;
  const profile = readReference(read.value["profile"]);
  const endFace = readReference(read.value["endFace"]);
  const target = readReference(read.value["target"]);
  return profile?.kind === "step" && endFace?.kind === "face"
    ? {
        profile,
        endFace,
        target: target?.kind === "body" ? target : undefined,
        reverse: read.value["reverse"] === true,
        uses: [...leaves(faceExtrusionStep.fields, read.value)],
      }
    : undefined;
}

export function drawFaceExtrusion(
  engine: Engine,
  design: Design,
  source: Shapes,
  given: unknown,
  tolerance: number,
  topology: (body: Body) => ReturnType<Engine["topology"]>,
): BuiltFacePreview {
  const input = faceInput(given);
  if (!input) return refused("unavailable");
  const id = previewStep(design);
  const site = new StepSite(id, source, input.uses, engine, topology, undefined);
  try {
    const profile = site.sketch(input.profile);
    const depth = depthToFace(profile, site.flatFace(input.endFace), input.reverse);
    if (input.target) {
      const drawn = drawCutExtent(engine, id, site.body(input.target), profile, depth, input.reverse, tolerance);
      return drawn.status === "refused" ? drawn : { ...drawn, depth };
    }
    const body = extrusionSolid(site.engine, id, profile, depth);
    return { status: "ready", depth, bodies: [{ id: `${id}/1`, mesh: engine.draw(body, tolerance).mesh }] };
  } catch (error) {
    return refusal(failureOf(error));
  } finally {
    site.abandon();
  }
}

export function readFacePreview(
  engine: Engine,
  design: Design,
  source: Shapes | undefined,
  request: FacePreviewRequest,
  tolerance: number,
  topology: (body: Body) => ReturnType<Engine["topology"]>,
  show: (body: Body) => Omit<BuiltBody, "id">,
): BuiltFaceReply | undefined {
  if (!source) return undefined;
  return request.kind === "prepare"
    ? { kind: "prepare", bodies: [...source.bodies].map(([id, body]) => ({ id, ...show(body) })) }
    : { kind: "preview", result: drawFaceExtrusion(engine, design, source, request.input, tolerance, topology) };
}
