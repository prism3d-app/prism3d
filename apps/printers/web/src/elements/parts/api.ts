import {
  type BrowserRuntime,
  type DataOwner,
  type Mutation,
  type ReadValue,
  type RequestContext,
  type Resource,
  ResourceController,
} from "@prism3d/shared/runtime";
import type { ReactiveControllerHost } from "lit";
import * as z from "zod/mini";
import {
  createdSchema,
  type Details,
  detailSchema,
  type Inventory,
  type ItemDetail,
  type ItemId,
  listSchema,
  type ProfileId,
  type StockKind,
} from "./wire";

// Manual inventory uses explicit refreshes, not the fleet's printer event stream.
export const owner: DataOwner = { id: "printers" };
export const inventoryKey = ["parts"] as const;
export const detailsKey = ["part-detail"] as const;
const detailKey = (id: ItemId) => [...detailsKey, id] as const;
const itemPath = (id: ItemId) => `parts/${encodeURIComponent(id)}`;

export type ReadAnswer<T> =
  { readonly status: "ready"; readonly data: T } | { readonly status: "no_access" | "missing" };

export function readyData<T>(read: ReadValue<ReadAnswer<T>> | undefined) {
  const data = read?.status === "ready" || read?.status === "failed" ? read.data : undefined;
  return data?.status === "ready" ? data.data : undefined;
}

/** Detail and author lookups follow the open item, not forms or list filters. */
export class PartsResources {
  readonly inventory: ResourceController<ReadAnswer<Inventory>>;
  readonly detail: ResourceController<ReadAnswer<ItemDetail>>;
  private readonly names: ResourceController<ReadonlyMap<ProfileId, string>>;
  private item: ItemId | undefined;
  private authors = "";

  constructor(host: ReactiveControllerHost) {
    this.inventory = new ResourceController(host);
    this.detail = new ResourceController(host);
    this.names = new ResourceController(host);
  }

  connect(runtime: BrowserRuntime) {
    this.inventory.use(runtime, inventoryResource);
  }

  show(runtime: BrowserRuntime, id: ItemId | undefined) {
    if (this.item !== id) {
      this.item = id;
      this.detail.use(runtime, id === undefined ? undefined : itemResource(id));
    }
    const history = readyData(this.detail.value)?.history ?? [];
    const ids = [...new Set(history.map(({ author_id }) => author_id))].sort();
    const key = JSON.stringify(ids);
    if (this.authors !== key) {
      this.authors = key;
      this.names.use(runtime, ids.length ? authorNamesResource(ids) : undefined);
    }
  }

  author(id: ProfileId, viewer: ProfileId | undefined) {
    const names = this.names.value;
    return (names?.status === "ready" ? names.data.get(id) : undefined) ?? (id === viewer ? "You" : "Unknown profile");
  }
}

export async function readParts<T>(
  { request }: RequestContext,
  path: string,
  schema: z.ZodMiniType<T>,
): Promise<ReadAnswer<T>> {
  const response = await request(path);
  if (response.status === 401 || response.status === 403) return { status: "no_access" };
  if (response.status === 404) return { status: "missing" };
  if (!response.ok) throw new Error("Parts inventory could not be read.");
  return { status: "ready", data: schema.parse(await response.json()) };
}

export const inventoryResource: Resource<ReadAnswer<Inventory>> = {
  owner,
  key: inventoryKey,
  staleTime: 0,
  read: (context) => readParts(context, "parts", listSchema),
};

export function itemResource(id: ItemId): Resource<ReadAnswer<ItemDetail>> {
  return {
    owner,
    key: detailKey(id),
    staleTime: 0,
    reportRefreshing: true,
    read: (context) => readParts(context, itemPath(id), detailSchema),
  };
}

interface StockDraft {
  readonly kind: StockKind;
  readonly quantity: number;
  readonly note: string | null;
}

export type Change =
  | { readonly kind: "add"; readonly draft: Details & { readonly on_hand: number } }
  | { readonly kind: "edit"; readonly id: ItemId; readonly revision: number; readonly draft: Details }
  | { readonly kind: "stock"; readonly id: ItemId; readonly revision: number; readonly draft: StockDraft };

export type WriteFailure = "conflict" | "invalid" | "quantity" | "missing" | "no_access" | "save_failed";
type WriteAnswer = { readonly status: "saved"; readonly id: ItemId } | { readonly status: WriteFailure };

const rejected: Partial<Record<number, WriteFailure>> = {
  400: "invalid",
  401: "no_access",
  403: "no_access",
  404: "missing",
  409: "conflict",
  422: "invalid",
};

function refusal(status: number, kind: Change["kind"]): WriteAnswer {
  return { status: status === 422 && kind === "stock" ? "quantity" : (rejected[status] ?? "save_failed") };
}

function endpoint(change: Change): [path: string, method: string, body: object] {
  if (change.kind === "add") return ["parts", "POST", change.draft];
  const path = itemPath(change.id);
  const body = { ...change.draft, revision: change.revision };
  return change.kind === "edit" ? [path, "PUT", body] : [`${path}/stock`, "POST", body];
}

export const changeInventory: Mutation<Change, WriteAnswer> = {
  owner,
  transient: true,
  record: (change) => (change.kind === "add" ? inventoryKey : detailKey(change.id)),
  async write(change, { request }) {
    const [path, method, body] = endpoint(change);
    const response = await request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) return refusal(response.status, change.kind);
    const id = change.kind === "add" ? createdSchema.parse(await response.json()).id : change.id;
    return { status: "saved", id };
  },
  effects(result, change, cache) {
    if (result.status === "saved") cache.invalidate(inventoryKey, detailKey(result.id));
    if (change.kind !== "add" && result.status === "missing") {
      cache.replace(itemResource(change.id), { status: "missing" });
      cache.invalidate(inventoryKey);
    }
    if (result.status === "no_access") cache.replace(inventoryResource, { status: "no_access" });
  },
};

const profileName = z.object({ name: z.string() });

/** The same Host display-name endpoint used by the Maintenance log. */
export function authorNamesResource(ids: readonly ProfileId[]): Resource<ReadonlyMap<ProfileId, string>> {
  return {
    owner: { id: "host" },
    key: ["parts-authors", ids],
    oneVisit: true,
    async read({ request, signal }) {
      const names = await Promise.all(
        ids.map(async (id) => {
          try {
            const response = await request(`people/${encodeURIComponent(id)}/name`);
            if (!response.ok) return [];
            const { name } = profileName.parse(await response.json());
            return name.trim() ? [[id, name] as const] : [];
          } catch {
            signal.throwIfAborted();
            return [];
          }
        }),
      );
      return new Map(names.flat());
    },
  };
}
