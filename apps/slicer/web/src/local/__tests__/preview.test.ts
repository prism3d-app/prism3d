import { afterEach, expect, test } from "bun:test";
import { parseToolpath } from "../../toolpath/parse";
import { previewFixture } from "./preview-fixture";

const { Worker: original } = globalThis;
afterEach(() => Object.assign(globalThis, { Worker: original }));

// Hold only the preview reply. The SDK worker has already transferred its checked output.
function holdPreview(refuseTransfer = false) {
  const reads: Reader[] = [];
  class Reader extends EventTarget {
    request: unknown;
    stopped = false;
    postMessage(request: unknown) {
      this.request = request;
      reads.push(this);
      if (refuseTransfer) throw new DOMException("Transfer refused", "DataCloneError");
    }
    terminate() {
      this.stopped = true;
    }
    async deliver() {
      if (!(this.request instanceof Blob)) throw new Error("Expected ordinary G-code, not a server projection");
      const data = parseToolpath(new Uint8Array(await this.request.arrayBuffer()));
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
  }
  Object.assign(globalThis, { Worker: Reader });
  return reads;
}

test("only the exact model and plate may open the SDK Blob, even with the same engine", async () => {
  const { preview, slice } = previewFixture();
  const { complete } = await slice("plate1");
  const other = previewFixture();
  const sibling = await other.slice("plate1");
  const reads = holdPreview();
  const wrongModel = other.preview.open("plate1", complete);
  const wrongPlate = preview.open("plate2", complete);
  const substituted = preview.open("plate1", { ...complete, file: sibling.complete.file });
  expect(reads).toHaveLength(0);
  await Promise.all([wrongModel, wrongPlate, substituted]);
  const opened = preview.open("plate1", complete);
  expect(preview.result("plate1")).toEqual({ status: "opening" });
  expect(preview.result("plate2")).toBeUndefined();
  expect(reads[0]?.request).toBe(complete.file);
  await reads[0]?.deliver();
  await opened;
  expect(preview.result("plate1")).toMatchObject({ status: "toolpath", path: { heights: new Float64Array([3]) } });
  expect(reads[0]?.stopped).toBe(true);
  preview.close();
  expect(preview.result("plate1")).toBeUndefined();
  expect(complete.current()).toBe(true);
});

test.each(["edit", "engine", "cancel", "session", "close"])("%s stops the preview worker", async (stop) => {
  const { plans, preview, slice } = previewFixture();
  const { complete, cancel, session } = await slice("plate1");
  const reads = holdPreview();
  const pending = preview.open("plate1", complete);
  if (stop === "edit") plans.edit("plate1", { materials: [0], layerHeights: [] });
  if (stop === "engine") plans.select("plate1", { distributionId: "other", key: "other", slots: 1 });
  if (stop === "cancel") cancel.abort();
  if (stop === "session") session.abort();
  if (stop === "close") plans.close();
  expect(reads[0]?.stopped).toBe(true);
  await reads[0]?.deliver();
  await pending;
  expect(preview.result("plate1")).toBeUndefined();
  await preview.open("plate1", complete);
  expect(reads).toHaveLength(1);
});

test("a replaced preview cannot overwrite another plate or close it on a later edit", async () => {
  const { plans, preview, slice } = previewFixture();
  const first = await slice("plate1");
  const second = await slice("plate2");
  const reads = holdPreview();
  const prior = preview.open("plate1", first.complete);
  const next = preview.open("plate2", second.complete);
  expect(reads[0]?.stopped).toBe(true);
  await reads[1]?.deliver();
  await next;
  await reads[0]?.deliver();
  await prior;
  plans.edit("plate1", { materials: [0], layerHeights: [] });
  expect(preview.result("plate1")).toBeUndefined();
  const result = preview.result("plate2");
  if (result?.status !== "toolpath") throw new Error(result?.status);
  expect(result.path.lines[0]?.points).toEqual(new Float32Array([1, 2, 3, 20, 2, 3]));
  second.session.abort();
  expect(preview.result("plate2")).toBeUndefined();
});

test("non-G-code and oversized results do not reach a worker; a supported result can still open", async () => {
  const { preview, slice } = previewFixture();
  const unsupported = await slice("plate1", "bgcode");
  const oversized = await slice("plate2", "gcode", 16 * 1024 * 1024 + 1);
  const reads = holdPreview();
  await preview.open("plate1", unsupported.complete);
  expect(preview.result("plate1")).toEqual({ status: "toolpath-unsupported" });
  await preview.open("plate2", oversized.complete);
  expect(preview.result("plate2")).toEqual({ status: "toolpath-large" });
  expect(reads).toHaveLength(0);
  Object.assign(globalThis, { Worker: original });
  const { complete } = await slice("plate2");
  const retry = holdPreview();
  const opened = preview.open("plate2", complete);
  await retry[0]?.deliver();
  await opened;
  expect(preview.result("plate2")?.status).toBe("toolpath");
  preview.close();
});

test("malformed preview packets fail closed; closing mid-read leaves the result available for retry", async () => {
  const { preview, slice } = previewFixture();
  const { complete } = await slice("plate1");
  const reads = holdPreview();
  const invalid = preview.open("plate1", complete);
  reads[0]?.dispatchEvent(new MessageEvent("message", { data: { status: "toolpath", path: {} } }));
  await invalid;
  expect(preview.result("plate1")).toEqual({ status: "failed" });
  const cancelled = preview.open("plate1", complete);
  preview.close();
  expect(reads[1]?.stopped).toBe(true);
  await cancelled;
  expect(preview.result("plate1")).toBeUndefined();
  const retry = preview.open("plate1", complete);
  await reads[2]?.deliver();
  await retry;
  expect(preview.result("plate1")?.status).toBe("toolpath");
  preview.close();
});

test("a failed transfer releases the worker and does not consume the SDK output", async () => {
  const { preview, slice } = previewFixture();
  const { complete } = await slice("plate1");
  const reads = holdPreview(true);
  await preview.open("plate1", complete);
  expect(preview.result("plate1")).toEqual({ status: "failed" });
  expect(reads[0]?.stopped).toBe(true);
  expect(complete.current()).toBe(true);
  preview.close();
});
