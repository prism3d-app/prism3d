import { unreadable } from "@prism3d/shared/archive";
import { TOOLPATH_BYTES, type ToolpathResult } from "./format";
import { parseToolpath, type ToolpathSource } from "./parse";

type WorkerResult = ToolpathResult | { readonly status: "failed" | "capacity" };

function transfers({
  heights,
  lines,
  travel,
  commandedFeedMmPerSecond,
}: Extract<ToolpathResult, { status: "toolpath" }>["path"]) {
  const buffers = [
    heights.buffer,
    ...lines.flatMap(({ points, ends, ordinals }) => [points.buffer, ends.buffer, ordinals.buffer]),
  ];
  if (commandedFeedMmPerSecond) buffers.push(commandedFeedMmPerSecond.buffer);
  if (travel && travel !== "omitted") buffers.push(travel.points.buffer, travel.before.buffer);
  return buffers;
}

async function read(file: Blob, source: ToolpathSource): Promise<ToolpathResult> {
  if (file.size > TOOLPATH_BYTES) return { status: "toolpath-large" };
  let bytes: ArrayBuffer;
  try {
    bytes = await file.arrayBuffer();
  } catch (error) {
    if (unreadable(error)) return { status: "toolpath-unreadable" };
    throw error;
  }
  return parseToolpath(new Uint8Array(bytes), source);
}

function readRequest(data: unknown): WorkerResult | Promise<ToolpathResult> {
  if (data instanceof Blob) return read(data, "file");
  // Only the caller that obtained the matching verified server result opts in.
  if (
    typeof data === "object" &&
    data !== null &&
    "kind" in data &&
    data.kind === "server-orca-u1" &&
    "file" in data &&
    data.file instanceof Blob
  ) {
    return read(data.file, data.kind);
  }
  return { status: "failed" };
}

self.addEventListener(
  "message",
  async ({ data }: MessageEvent<unknown>) => {
    let result: WorkerResult;
    try {
      result = await readRequest(data);
    } catch (error) {
      result = { status: error instanceof RangeError ? "capacity" : "failed" };
    }
    const buffers = result.status === "toolpath" ? transfers(result.path) : [];
    self.postMessage(result, { transfer: buffers });
  },
  { once: true },
);
