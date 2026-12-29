import { settingsHref } from "../../../../../../shared/web/src/settings";

export type StoreId = string;

export type StoreView = { readonly kind: "list" | "add" } | { readonly kind: "edit" | "archive"; readonly id: StoreId };

export const storeList: StoreView = { kind: "list" };

export function storeId(value: unknown): value is StoreId {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

export function readStoreView(params: URLSearchParams): StoreView | null {
  if (params.get("view") !== "stores") return null;
  const action = params.get("action");
  if (action === "add") return { kind: "add" };
  const id = params.get("store");
  if ((action === "edit" || action === "archive") && storeId(id)) return { kind: action, id };
  return storeList;
}

export function storeHref(ingressPath: string, view: StoreView) {
  const params = new URLSearchParams({ view: "stores" });
  if (view.kind !== "list") params.set("action", view.kind);
  if ("id" in view) params.set("store", view.id);
  return settingsHref(ingressPath, `/settings?${params}`);
}
