import type { ResultBody } from "@prism3d/shared/cad/result";
import { isRecord } from "@prism3d/shared/cad/shape";
import { CUT_UNAVAILABLE, type CutPreviewRefused } from "../build/cut-preview";
import { type Drawn, isStandaloneMeshDrawing, standaloneDrawing } from "./drawing";

export type CutPreview = { readonly status: "ready"; readonly drawing: Drawn } | CutPreviewRefused;

export function cutDrawing(bodies: readonly ResultBody[]): CutPreview {
  const drawing = standaloneDrawing(bodies);
  return drawing.status === "ready" ? { status: "ready", drawing } : CUT_UNAVAILABLE;
}

function isCutRefusal(reason: unknown): reason is CutPreviewRefused["reason"] {
  return reason === "empty" || reason === "split" || reason === "no-material" || reason === "unavailable";
}

export function readCutPreview(value: unknown): CutPreview | undefined {
  if (value === undefined) return undefined;
  if (isRecord(value)) {
    const { status, drawing, reason } = value;
    if (status === "ready" && isStandaloneMeshDrawing(drawing) && drawing.bodies.length >= 2)
      return { status, drawing };
    if (status === "refused" && isCutRefusal(reason)) return { status, reason };
  }
  return CUT_UNAVAILABLE;
}
