import { AppAddresses } from "./addresses";
import type { FetchApi } from "./contracts";

interface Profile {
  readonly profile: string;
  readonly version: number;
}

export type Access =
  | (Profile & { readonly role: "user"; readonly printer_ids: readonly string[] | null })
  | (Profile & { readonly role: "admin" });

export interface Session {
  /** Host-owned generation. Advance it on a known session replacement, even for the same profile. */
  readonly epoch: number;
  readonly access: Access;
  /** Only a Host-verified personal browser may retain private data locally. */
  readonly remembered?: true;
}

export type SessionResult = Pick<Session, "access" | "remembered"> | { readonly status: 401 | 403 | 503 };

function printerIds(value: unknown): readonly string[] | null | undefined {
  if (value === null) return null;
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === "string" && id.trim() !== "")) return;
  return new Set(value).size === value.length ? [...value].sort() : undefined;
}

function profileOf(profile: unknown, version: unknown): Profile | undefined {
  if (typeof profile !== "string" || !profile.trim()) return undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) return undefined;
  return { profile, version };
}

function isPermissionObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function accessOf(value: unknown): Access | undefined {
  if (!isPermissionObject(value)) return undefined;
  const { role, profile, version, printer_ids } = value;
  const known = profileOf(profile, version);
  if (!known) return undefined;
  if (role === "admin" && !("printer_ids" in value)) return { role, ...known };
  if (role !== "user") return undefined;
  const ids = printerIds(printer_ids);
  return ids === undefined ? undefined : { role, ...known, printer_ids: ids };
}

async function permissionResult(response: Response): Promise<SessionResult> {
  if (response.status === 401 || response.status === 403) return { status: response.status };
  const access = response.ok ? accessOf(await response.json()) : undefined;
  if (!access) return { status: 503 };
  return response.headers.get("X-Prism3D-Browser-Mode") === "personal" ? { access, remembered: true } : { access };
}

/** Reads the existing permission preview; it does not expose a cookie/session identifier. */
export async function readAccess(
  ingressPath: string,
  signal: AbortSignal,
  options: { readonly fetch?: FetchApi } = {},
): Promise<SessionResult> {
  const url = new AppAddresses(ingressPath, []).permissions();
  try {
    const request = options.fetch ?? globalThis.fetch;
    const response = await request(url, { credentials: "same-origin", cache: "no-store", signal });
    signal.throwIfAborted();
    const result = await permissionResult(response);
    signal.throwIfAborted();
    return result;
  } catch {
    signal.throwIfAborted();
    return { status: 503 };
  }
}
