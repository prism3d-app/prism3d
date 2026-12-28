import type { Edit, Target } from "./api";

export const issues = {
  name: "Enter a display name up to 128 bytes long, without control characters.",
  server: "Enter a trusted HTTPS server without credentials, path, query or fragment.",
  topic: "Enter a single topic of 1–64 letters, digits, hyphens or underscores.",
  token: "Enter a token without spaces or non-printable characters, or leave it blank.",
  service: "Use notify. followed by lowercase letters, numbers or underscores, or leave it blank.",
};
export type Field = keyof typeof issues;
export type Setup = { kind: "ntfy" } | { kind: "home_assistant"; source: string };

// Mirrors Host's byte limit, not a count of UTF-16 code units.
const NAME_BYTES = 128;
export const DEFAULT_SERVER = "https://ntfy.sh";

function ntfy(data: FormData): Target | Field {
  const server = String(data.get("server") || DEFAULT_SERVER);
  const topic = String(data.get("topic") ?? "");
  const token = String(data.get("token") ?? "");
  // Check the original authority too: URL silently normalizes /topic/.. and empty user info.
  if (!/^https:\/\/[^@\\/?#\s]+\/?$/i.test(server) || !URL.canParse(server)) return "server";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(topic)) return "topic";
  if (/[^!-~]/.test(token)) return "token";
  return { provider: "ntfy", server, topic, ...(token && { token }) };
}

function homeAssistant(data: FormData, source: string): Target | Field {
  const service = String(data.get("service") ?? "").trim();
  if (service && service !== "persistent_notification.create" && !/^notify\.[a-z0-9_]{1,255}$/.test(service)) {
    return "service";
  }
  return { provider: "home_assistant", source_revision: source, ...(service && { service }) };
}

export function addition(page: Setup, data: FormData): Edit | Field {
  const name = String(data.get("name") ?? "").trim();
  if (!name || new TextEncoder().encode(name).length > NAME_BYTES || /\p{Cc}/u.test(name)) return "name";
  const target = page.kind === "ntfy" ? ntfy(data) : homeAssistant(data, page.source);
  return typeof target === "string" ? target : { action: "add", name, enabled: false, target };
}
