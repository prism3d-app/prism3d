import { isRecord } from "@prism3d/shared/cad/shape";
import type { Mutation, RequestContext, Resource } from "@prism3d/shared/runtime";
import { type Reply, readReply } from "./stream";

const host = { id: "host" };
const providerPath = "ai/providers";
const labels = new Map([
  ["anthropic", "Anthropic"],
  ["openai", "OpenAI"],
  ["gemini", "Google Gemini"],
  ["xai", "xAI"],
  ["chatgpt", "ChatGPT"],
  ["openai_compatible", "OpenAI-compatible"],
]);

export interface Connection {
  readonly id: string;
  readonly revision: string;
  readonly label: string;
}

interface Model {
  readonly id: string;
  readonly name: string;
  readonly unsuitable: string | undefined;
}

export type ModelChoice = {
  readonly connection: Connection;
  readonly model: Model;
};

const supplied = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function connection(given: unknown): Connection {
  if (!isRecord(given)) throw new TypeError("Invalid AI connection");
  const { id, updated_at, kind, address, shared } = given;
  const label = typeof kind === "string" && labels.get(kind);
  if (!supplied(id) || !supplied(updated_at) || !label) throw new TypeError("Invalid AI connection");
  return {
    id,
    revision: updated_at,
    label: [label, shared === true && "Shared local", address].filter(Boolean).join(" · "),
  };
}

function model(given: unknown): Model {
  if (!isRecord(given)) throw new TypeError("Invalid AI model");
  const { id, name, capabilities } = given;
  if (typeof id !== "string" || !id || typeof name !== "string" || !isRecord(capabilities))
    throw new TypeError("Invalid AI model");
  const unsuitable =
    capabilities["tools"] === false
      ? "Tools not supported"
      : capabilities["streaming"] === false
        ? "Streaming not supported"
        : undefined;
  return { id, name, unsuitable };
}

export class ListingError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

async function refusal(response: Response): Promise<string> {
  if (response.status === 401 || response.status === 403) return "access_lost";
  if (response.status === 404) return "provider_unavailable";
  if (response.status === 413) return "too_large";
  const body: unknown = await response.json().catch(() => null);
  return isRecord(body) && typeof body["code"] === "string" ? body["code"] : "provider_error";
}

async function listing<T>(context: RequestContext, path: string, list: string, read: (given: unknown) => T) {
  const response = await context.request(path, { redirect: "error" });
  if (!response.ok) throw new ListingError(await refusal(response));
  const given: unknown = await response.json();
  const entries = isRecord(given) && given[list];
  if (!Array.isArray(entries)) throw new TypeError("Invalid AI listing");
  return entries.map(read);
}

export const connections: Resource<readonly Connection[]> = {
  owner: host,
  key: ["ai", "providers", "cad"],
  reportRefreshing: true,
  read: (context) => listing(context, providerPath, "providers", connection),
};

export const models = ({ id, revision }: Connection): Resource<readonly Model[]> => ({
  owner: host,
  key: ["ai", "providers", "cad-models", id, revision],
  reportRefreshing: true,
  read: (context) => listing(context, `${providerPath}/${encodeURIComponent(id)}/models`, "models", model),
});

interface Turn {
  readonly choice: ModelChoice;
  readonly text: string;
  readonly signal: AbortSignal;
  readonly onText: (delta: string) => void;
}

export const turn: Mutation<Turn, Reply> = {
  owner: host,
  record: () => ["ai", "cad-turn"],
  transient: true,
  async write({ choice: { connection, model }, text, signal, onText }, context) {
    const response = await context.request("ai/cad/turn", {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify({
        provider: connection.id,
        revision: connection.revision,
        model: model.id,
        messages: [{ role: "user", text, images: [] }],
      }),
      signal,
    });
    return response.ok ? readReply(response, signal, onText) : { status: "refused", code: await refusal(response) };
  },
};
