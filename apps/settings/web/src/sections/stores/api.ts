import type { Mutation, Resource } from "@prism3d/shared/runtime";
import { host, json, listOf, record, SettingsReadError, text } from "../sign-in/session";
import { type StoreId, storeId } from "./address";

export interface StoreFields {
  readonly name: string;
  readonly homepage: string | null;
}

export interface Store extends StoreFields {
  readonly id: StoreId;
}

export type Write =
  | { readonly kind: "add"; readonly id: StoreId; readonly fields: StoreFields; readonly separate_from: StoreId | null }
  | { readonly kind: "edit"; readonly id: StoreId; readonly fields: StoreFields }
  | { readonly kind: "archive"; readonly id: StoreId };

export interface Similar {
  readonly kind: "similar";
  readonly store: Store;
  readonly sameHomepage: boolean;
}

export type WriteError = "denied" | "save_failed" | "store_changed" | "store_name_invalid" | "store_homepage_invalid";
type Outcome = { readonly kind: "saved" } | Similar | { readonly kind: "error"; readonly code: WriteError };

const PATH = "settings/stores";

function validStore(value: unknown): value is Store {
  return (
    record(value) &&
    storeId(value["id"]) &&
    text(value["name"]) &&
    (value["homepage"] === null || homepageUrl(value["homepage"]) !== null)
  );
}

export function homepageUrl(value: unknown): URL | null {
  if (!text(value)) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

export const stores: Resource<readonly Store[]> = {
  owner: host,
  key: ["stores"],
  reportRefreshing: true,
  async read({ request, session }) {
    const response = await request(PATH, { headers: { "X-Filament-If-Profile": session.access.profile } });
    if (!response.ok) throw new SettingsReadError(response.status);
    const body = await json(response);
    if (!listOf(body, validStore)) throw new Error("Invalid Stores response");
    return body;
  },
};

function errorCode(status: number, code: unknown): WriteError {
  if (status === 401 || status === 403) return "denied";
  switch (code) {
    case "store_changed":
    case "store_name_invalid":
    case "store_homepage_invalid":
      return code;
    default:
      return "save_failed";
  }
}

function result(response: Response, value: unknown): Outcome {
  const body = record(value) ? value : undefined;
  if (!response.ok) return { kind: "error", code: errorCode(response.status, body?.["code"]) };
  if (response.status === 204 || body?.["kind"] === "saved") return { kind: "saved" };
  if (body?.["kind"] === "similar") return similar(body);
  return { kind: "error", code: "save_failed" };
}

function similar(body: Record<string, unknown>): Outcome {
  const { store, same_homepage: sameHomepage } = body;
  return validStore(store) && typeof sameHomepage === "boolean"
    ? { kind: "similar", store, sameHomepage }
    : { kind: "error", code: "save_failed" };
}

export const changeStores: Mutation<Write, Outcome> = {
  owner: host,
  record: () => stores.key,
  async write(write, { request, session }) {
    const path = write.kind === "add" ? PATH : `${PATH}/${encodeURIComponent(write.id)}`;
    const headers = { "X-Filament-If-Profile": session.access.profile };
    const response = await request(
      path,
      write.kind === "archive"
        ? { method: "DELETE", headers }
        : {
            method: write.kind === "add" ? "POST" : "PUT",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(
              write.kind === "add"
                ? { id: write.id, fields: write.fields, separate_from: write.separate_from }
                : write.fields,
            ),
          },
    );
    return result(response, response.status === 204 ? null : await json(response));
  },
  effects(outcome, _input, cache) {
    // A warning can name a store created after this visit read the directory.
    if (outcome.kind !== "error" || outcome.code === "store_changed") {
      cache.invalidate(stores.key);
    }
  },
};
