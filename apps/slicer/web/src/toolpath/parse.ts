import { readBlock } from "./block";
import {
  linePurpose,
  type Purpose,
  TOOLPATH_BYTES,
  TOOLPATH_LINE_BYTES,
  TOOLPATH_LINES,
  type ToolpathResult,
} from "./format";
import { Motion } from "./motion";
import { Paths } from "./paths";

const LF = 10;
const CR = 13;
const TAB = 9;

function decode(decoder: TextDecoder, bytes: Uint8Array, first: boolean) {
  if (bytes.at(-1) === CR) bytes = bytes.subarray(0, -1);
  // Reject binary controls anywhere in the line, including in comments.
  if (bytes.some((byte) => (byte < 32 && byte !== TAB) || byte === 127)) return;
  try {
    const line = decoder.decode(bytes);
    return (first ? line.replace(/^\uFEFF/, "") : line).trim();
  } catch {
    return undefined; // Invalid UTF-8.
  }
}

class Reader {
  readonly paths = new Paths();
  readonly #motion = new Motion();
  #purpose: Purpose = "other";

  line(text: string) {
    if (text.startsWith(";")) {
      this.#purpose = linePurpose(text.slice(1)) ?? this.#purpose;
      return;
    }
    const comment = text.indexOf(";");
    const code = (comment === -1 ? text : text.slice(0, comment)).trimEnd();
    if (!code) return;
    const block = readBlock(code);
    if (typeof block === "string") return block;
    const segment = this.#motion.accept(block);
    if (typeof segment === "string") return segment;
    return segment && this.paths.add(segment, this.#purpose);
  }
}

function readLines(bytes: Uint8Array, reader: Reader) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let count = 0;
  for (let start = 0; start < bytes.length; ) {
    const lf = bytes.indexOf(LF, start);
    const end = lf === -1 ? bytes.length : lf;
    const next = Math.min(end + 1, bytes.length);
    if (next - start > TOOLPATH_LINE_BYTES || ++count > TOOLPATH_LINES) return "toolpath-large";
    const line = decode(decoder, bytes.subarray(start, end), start === 0);
    if (line === undefined) return "toolpath-invalid";
    const status = reader.line(line);
    start = next;
    if (status) return status;
  }
  return undefined;
}

export function parseToolpath(bytes: Uint8Array): ToolpathResult {
  if (bytes.length > TOOLPATH_BYTES) return { status: "toolpath-large" };
  const reader = new Reader();
  const status = readLines(bytes, reader);
  if (status) return { status };
  const path = reader.paths.finish();
  return path ? { status: "toolpath", path } : { status: "toolpath-empty" };
}
