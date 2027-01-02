import { expect, test } from "bun:test";
import type { ResultBody } from "@prism3d/shared/cad/result";
import { facePreviewReply, sendFacePreview } from "../extrude-face-preview";
import type { FromWorker } from "../worker-messages";

test("refuses a face preview that exceeds the drawable body limit", () => {
  const sample: ResultBody = {
    id: "s_preview/1",
    mesh: { points: new Float32Array(9), triangles: Uint32Array.of(0, 1, 2) },
  };
  const result = { status: "ready", depth: 8, bodies: Array<ResultBody>(2_049).fill(sample) } as const;
  expect(facePreviewReply({ kind: "preview", result })).toEqual({
    kind: "preview",
    result: { status: "refused", reason: "unavailable" },
  });
});

test("a failed drawing copy still answers the pending face request", () => {
  const fault = new DOMException("Cannot copy preview geometry", "DataCloneError");
  const faults: unknown[] = [];
  const sent: FromWorker[] = [];
  sendFacePreview(17, () => ({ kind: "prepare", bodies: [] }), {
    send(message) {
      if (message.type === "extrude-face-result" && message.result) throw fault;
      sent.push(message);
    },
    onFault: (error) => faults.push(error),
  });
  expect(faults).toEqual([fault]);
  expect(sent).toEqual([{ type: "extrude-face-result", id: 17, result: undefined }]);
});
