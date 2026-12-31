import { commandText, readBlock } from "./block";
import { CommandedFeeds } from "./commanded-feeds";
import { filamentLines } from "./filament-lines";
import {
  linePurpose,
  type Purpose,
  TOOLPATH_BYTES,
  TOOLPATH_LINE_BYTES,
  TOOLPATH_LINES,
  type ToolpathResult,
} from "./format";
import { ManualFilaments } from "./manual-filaments";
import { Motion, type Segment } from "./motion";
import { OrcaU1Plan, type ReadLine } from "./orca-u1";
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
  readonly #filaments;
  readonly #feeds;
  #purpose: Purpose = "other";

  constructor(source: ToolpathSource) {
    this.#filaments = source === "file" ? new ManualFilaments() : undefined;
    this.#feeds = source === "file" ? new CommandedFeeds() : undefined;
  }

  line(text: string) {
    if (text.startsWith(";")) {
      this.#filaments?.comment(text);
      this.#purpose = linePurpose(text.slice(1)) ?? this.#purpose;
      return;
    }
    const code = commandText(text);
    if (!code) return;
    const block = readBlock(code);
    if (typeof block === "string") return block;
    const move = this.#motion.accept(block);
    if (typeof move === "string") return move;
    this.#feeds?.observe(block);
    if (!move) return;
    if (!("kind" in move)) return this.#deposit(move);
    if (move.kind === "travel") this.paths.travel(move.segment);
    else this.paths.breakTravel();
    return undefined;
  }

  #deposit(move: Segment) {
    const status = this.paths.add(move, this.#purpose);
    if (!status) {
      this.#filaments?.deposit();
      this.#feeds?.deposit();
    }
    return status;
  }

  finish() {
    const path = this.paths.finish();
    if (!path) return;
    const ids = this.#filaments?.finish();
    return {
      ...path,
      lines: ids ? filamentLines(path.lines, ids) : path.lines,
      commandedFeedMmPerSecond: this.#feeds?.finish() ?? null,
    };
  }
}

function readLines(bytes: Uint8Array, read: ReadLine) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let count = 0;
  for (let start = 0; start < bytes.length; ) {
    const lf = bytes.indexOf(LF, start);
    const end = lf === -1 ? bytes.length : lf;
    const next = Math.min(end + 1, bytes.length);
    if (next - start > TOOLPATH_LINE_BYTES || ++count > TOOLPATH_LINES) return "toolpath-large";
    const line = decode(decoder, bytes.subarray(start, end), start === 0);
    if (line === undefined) return "toolpath-invalid";
    const status = read(line);
    start = next;
    if (status) return status;
  }
  return undefined;
}

export type ToolpathSource = "file" | "server-orca-u1";

export function parseToolpath(bytes: Uint8Array, source: ToolpathSource = "file"): ToolpathResult {
  if (bytes.length > TOOLPATH_BYTES) return { status: "toolpath-large" };
  const reader = new Reader(source);
  const read: ReadLine = (line) => reader.line(line);
  const plan = source === "server-orca-u1" ? new OrcaU1Plan(read) : undefined;
  const status = readLines(bytes, plan ? (line) => plan.line(line) : read);
  if (status) return { status };
  if (plan && !plan.complete) return { status: "toolpath-unsupported" };
  const path = reader.finish();
  return path ? { status: "toolpath", path } : { status: "toolpath-empty" };
}
