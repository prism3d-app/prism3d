import { expect, spyOn, test } from "bun:test";
import { TOOLPATH_BYTES, type ToolpathResult } from "../format";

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
    expect(transfer).toEqual([result.path.heights.buffer, first.points.buffer, first.ends.buffer]);
    expect(await read(new Oversized())).toEqual({ result: { status: "toolpath-large" }, transfer: [] });
    expect(await read(new Unreadable(new RangeError("allocation refused")))).toEqual({
      result: { status: "capacity" },
      transfer: [],
    });
    expect(await read(new Unreadable(new Error("read failed")))).toEqual({
      result: { status: "failed" },
      transfer: [],
    });
    expect(await read("not a blob")).toEqual({ result: { status: "failed" }, transfer: [] });
  } finally {
    hook.mockRestore();
    post.mockRestore();
  }
});
