import type { BuiltFaceReply, FacePreviewRefusal } from "../build/extrude-face-preview";
import { type Drawn, drawnBody, standaloneDrawing } from "./drawing";
import type { FromWorker } from "./worker-messages";

export type ExtrudeFacePreview =
  | { readonly status: "ready"; readonly depth: number; readonly drawing: Drawn }
  | { readonly status: "refused"; readonly reason: FacePreviewRefusal };

export type FacePreviewReply =
  | { readonly kind: "prepare"; readonly drawing: Drawn }
  | { readonly kind: "preview"; readonly result: ExtrudeFacePreview };

export function facePreviewReply(reply: BuiltFaceReply | undefined): FacePreviewReply | undefined {
  if (!reply) return undefined;
  if (reply.kind === "prepare") return { kind: "prepare", drawing: standaloneDrawing(reply.bodies.map(drawnBody)) };
  const { result } = reply;
  if (result.status === "refused") return { kind: "preview", result };
  const drawing = standaloneDrawing(result.bodies);
  return {
    kind: "preview",
    result:
      drawing.status === "ready"
        ? { status: "ready", depth: result.depth, drawing }
        : { status: "refused", reason: "unavailable" },
  };
}

export function sendFacePreview(
  id: number,
  read: () => BuiltFaceReply | undefined,
  { send, onFault }: { send: (message: FromWorker) => void; onFault: (error: unknown) => void },
) {
  try {
    send({ type: "extrude-face-result", id, result: facePreviewReply(read()) });
  } catch (error) {
    onFault(error);
    send({ type: "extrude-face-result", id, result: undefined });
  }
}
