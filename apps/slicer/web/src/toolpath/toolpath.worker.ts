import { TOOLPATH_BYTES, type ToolpathResult } from "./format";
import { parseToolpath } from "./parse";

async function read(file: Blob): Promise<ToolpathResult> {
  if (file.size > TOOLPATH_BYTES) return { status: "toolpath-large" };
  return parseToolpath(new Uint8Array(await file.arrayBuffer()));
}

self.addEventListener(
  "message",
  async ({ data }: MessageEvent<unknown>) => {
    let result: ToolpathResult | { readonly status: "failed" | "capacity" };
    try {
      result = data instanceof Blob ? await read(data) : { status: "failed" };
    } catch (error) {
      result = { status: error instanceof RangeError ? "capacity" : "failed" };
    }
    const buffers =
      result.status === "toolpath"
        ? [result.path.heights.buffer, ...result.path.lines.flatMap(({ points, ends }) => [points.buffer, ends.buffer])]
        : [];
    self.postMessage(result, { transfer: buffers });
  },
  { once: true },
);
