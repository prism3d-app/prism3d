import { isRecord } from "@prism3d/shared/cad/shape";

export interface Usage {
  readonly input: number;
  readonly output: number;
}

type Proposal = { readonly name: string; readonly arguments: Record<string, unknown> };

export type Reply =
  | { readonly status: "done"; readonly call: Proposal | null; readonly usage: Usage | null }
  | { readonly status: "refused"; readonly code: string };

const broken: Reply = { status: "refused", code: "unreadable_answer" };
// JSON escaping in the normalized SSE can expand the bytes that the Host bounds upstream.
const MAX_STREAM_BYTES = 64 * 1024 * 1024;

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function proposal(call: unknown): Proposal | null | undefined {
  if (call === null) return null;
  if (!isRecord(call) || typeof call["id"] !== "string" || !call["id"]) return undefined;
  const { name, arguments: args } = call;
  // A first turn never retains or replays continuation material.
  return typeof name === "string" && isRecord(args) ? { name, arguments: args } : undefined;
}

function completion(call: unknown, usage: unknown): Reply {
  const offered = proposal(call);
  if (offered === undefined) return broken;
  if (usage === null) return { status: "done", call: offered, usage: null };
  if (!isRecord(usage)) return broken;
  const { input_tokens, output_tokens } = usage;
  return tokenCount(input_tokens) && tokenCount(output_tokens)
    ? { status: "done", call: offered, usage: { input: input_tokens, output: output_tokens } }
    : broken;
}

function event(data: string, text: (delta: string) => void): Reply | undefined {
  const value: unknown = JSON.parse(data);
  if (!isRecord(value)) return broken;
  if (value["type"] === "done") return completion(value["call"], value["usage"]);
  if (value["type"] === "error" && typeof value["code"] === "string") {
    return { status: "refused", code: value["code"] };
  }
  if (value["type"] !== "text" || typeof value["text"] !== "string") return broken;
  text(value["text"]);
  return undefined;
}

class HostEvents {
  #pending = "";
  #fields: string[] = [];
  #result: Reply | undefined;

  constructor(private readonly onText: (delta: string) => void) {}

  append(text: string) {
    const [first = "", ...lines] = text.split("\n");
    this.#pending += first;
    if (!lines.length) return true;
    const complete = this.#pending;
    this.#pending = lines.pop() ?? "";
    return this.#line(complete) && lines.every((line) => this.#line(line));
  }

  #line(raw: string) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith(":")) return true;
    if (line.startsWith("data:")) {
      this.#fields.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      return true;
    }
    if (line) return false;
    if (!this.#fields.length) return true;
    if (this.#result) return false;
    this.#result = event(this.#fields.join("\n"), this.onText);
    this.#fields = [];
    return true;
  }

  finish() {
    return !this.#pending && !this.#fields.length ? (this.#result ?? broken) : broken;
  }
}

async function readEvents(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal, events: HostEvents) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  while (true) {
    signal.throwIfAborted();
    const chunk = await reader.read();
    signal.throwIfAborted();
    if (chunk.done) return events.append(decoder.decode()) ? events.finish() : broken;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_STREAM_BYTES || !events.append(decoder.decode(chunk.value, { stream: true }))) return broken;
  }
}

/** Decode the Host's POST stream without EventSource's reconnect behavior. */
export async function readReply(
  response: Response,
  signal: AbortSignal,
  text: (delta: string) => void,
): Promise<Reply> {
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim();
  if (mediaType !== "text/event-stream" || !response.body) return broken;
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await readEvents(reader, signal, new HostEvents(text));
  } catch {
    return broken;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}
