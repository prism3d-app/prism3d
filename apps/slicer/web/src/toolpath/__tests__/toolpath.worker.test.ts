import { expect, spyOn, test } from "bun:test";
import { TOOLPATH_BYTES, type ToolpathResult } from "../format";
import { stockU1 } from "./stock-u1";

class Oversized extends Blob {
  override get size() {
    return TOOLPATH_BYTES + 1;
  }
}

class Unreadable extends Blob {
  constructor(private readonly error: Error) {
    super();
  }

  override arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.reject(this.error);
  }
}

test("the one-shot worker transfers only the bounded draw packet and classifies read failures", async () => {
  // Dispatch through a private event target: Bun's test processes share their global `self`.
  const hook = spyOn(self, "addEventListener").mockImplementation(() => {});
  type Reply = ToolpathResult | { readonly status: "failed" | "capacity" };
  const post = spyOn(self, "postMessage");
  try {
    await import("../toolpath.worker");
    const [name, listener, options] = hook.mock.calls[0] ?? [];
    if (name !== "message" || !listener) throw new Error("Missing worker message listener");
    expect(options).toEqual({ once: true });
    const read = (data: unknown) => {
      const report = Promise.withResolvers<{ result: Reply; transfer: readonly Transferable[] }>();
      post.mockImplementation((result: Reply, options?: WindowPostMessageOptions) => {
        report.resolve({ result, transfer: options?.transfer ?? [] });
      });
      const inbox = new EventTarget();
      inbox.addEventListener("message", listener, options);
      inbox.dispatchEvent(new MessageEvent("message", { data }));
      return report.promise;
    };
    const { result, transfer } = await read(new Blob(["G90\nM83\nG0 X0 Y0 Z1\nG1 X12 E1\n"]));
    if (result.status !== "toolpath") throw new Error(result.status);
    const first = result.path.lines[0];
    if (!first) throw new Error("Missing drawn line");
    expect(first.points).toEqual(new Float32Array([0, 0, 1, 12, 0, 1]));
    expect(result.path.speedBands).toBeNull();
    expect(transfer).toEqual([
      result.path.heights.buffer,
      first.points.buffer,
      first.ends.buffer,
      first.ordinals.buffer,
    ]);
    const traveled = await read(new Blob(["G90\nM83\nG0 X0 Y0 Z1\nG1 X12 E1 F1800\nG0 Y2\nG1 X15 E1 F3600\n"]));
    if (
      traveled.result.status !== "toolpath" ||
      !traveled.result.path.travel ||
      traveled.result.path.travel === "omitted"
    )
      throw new Error("Missing travel");
    const { travel, speedBands } = traveled.result.path;
    const { points, before } = travel;
    expect(speedBands).toEqual([
      { slot: 0, low: 30, high: 30 },
      { slot: 4, low: 60, high: 60 },
    ]);
    expect(traveled.transfer).toEqual([
      traveled.result.path.heights.buffer,
      ...traveled.result.path.lines.flatMap(({ points, ends, ordinals }) => [
        points.buffer,
        ends.buffer,
        ordinals.buffer,
      ]),
      points.buffer,
      before.buffer,
    ]);
    expect(before).toEqual(new Uint32Array([2]));
    expect(await read(new Oversized())).toEqual({ result: { status: "toolpath-large" }, transfer: [] });
    expect(await read(new Unreadable(new DOMException("file moved", "NotReadableError")))).toEqual({
      result: { status: "toolpath-unreadable" },
      transfer: [],
    });
    expect(await read(new Unreadable(new RangeError("allocation refused")))).toEqual({
      result: { status: "capacity" },
      transfer: [],
    });
    expect(await read(new Unreadable(new Error("read failed")))).toEqual({
      result: { status: "failed" },
      transfer: [],
    });
    expect(await read("not a blob")).toEqual({ result: { status: "failed" }, transfer: [] });
    const stock = new Blob([stockU1]);
    expect(await read(stock)).toEqual({ result: { status: "toolpath-unsupported" }, transfer: [] });
    const server = await read({ kind: "server-orca-u1", file: stock });
    if (server.result.status !== "toolpath") throw new Error(server.result.status);
    const { heights, lines, speedBands: serverFeed } = server.result.path;
    expect([...heights]).toEqual([0.25, 0.45]);
    expect(serverFeed).toBeNull();
    expect(server.transfer).toEqual([
      heights.buffer,
      ...lines.flatMap(({ points, ends, ordinals }) => [points.buffer, ends.buffer, ordinals.buffer]),
    ]);
    expect(await read({ kind: "server-orca-u1", file: "not a blob" })).toEqual({
      result: { status: "failed" },
      transfer: [],
    });
    expect(await read({ kind: "server-other", file: stock })).toEqual({ result: { status: "failed" }, transfer: [] });
  } finally {
    hook.mockRestore();
    post.mockRestore();
  }
});
