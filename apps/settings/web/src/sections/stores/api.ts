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
  async read({ request }) {
    const response = await request(PATH);
    if (!response.ok) throw new SettingsReadError(response.status);
    const body = await json(response);
    if (!listOf(body, validStore)) throw new Error("Invalid Stores response");
    return body;
  },
};

function result(response: Response, body: unknown): Outcome {
  if (response.status === 204 || (response.ok && record(body) && body["kind"] === "saved")) return { kind: "saved" };
  if (response.status === 401 || response.status === 403) return { kind: "error", code: "denied" };
  if (
    response.ok &&
    record(body) &&
    body["kind"] === "similar" &&
    validStore(body["store"]) &&
    typeof body["same_homepage"] === "boolean"
  )
    return { kind: "similar", store: body["store"], sameHomepage: body["same_homepage"] };
  const code = record(body) ? body["code"] : null;
  if (code === "store_changed" || code === "store_name_invalid" || code === "store_homepage_invalid") {
    return { kind: "error", code };
  }
  return { kind: "error", code: "save_failed" };
}

export const changeStores: Mutation<Write, Outcome> = {
  owner: host,
  record: () => stores.key,
  async write(write, { request }) {
    const path = write.kind === "add" ? PATH : `${PATH}/${encodeURIComponent(write.id)}`;
    const response = await request(
      path,
      write.kind === "archive"
        ? { method: "DELETE" }
        : {
            method: write.kind === "add" ? "POST" : "PUT",
            headers: { "Content-Type": "application/json" },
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
