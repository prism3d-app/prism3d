import { readShape } from "@prism3d/shared/cad/shape";
import { type BrowserRuntime, type Mutation, type Resource, RuntimeError } from "@prism3d/shared/runtime";
import type { Selection } from "../open/plate-plans";
import type { Availability } from "./picker";

type DistributionId = Selection["distributionId"];
type Outcome = "saved" | "stale" | "unavailable" | "invalid";

export type EngineChoices =
  | { readonly status: "loading" | "unavailable" }
  | {
      readonly status: "ready";
      readonly runtime: BrowserRuntime;
      readonly enabled: ReadonlySet<DistributionId>;
      readonly availability: () => Availability | undefined;
      readonly setEnabled: (id: DistributionId, enabled: boolean) => Promise<Outcome>;
    };

const PATH = "browser-engines";
const NIL = "00000000-0000-0000-0000-000000000000";
const MAX_DISTRIBUTIONS = 64;

interface Preference {
  readonly profile_scope: string;
  readonly revision: string;
  readonly enabled: readonly DistributionId[];
}

function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value);
}

function distribution(value: unknown): value is DistributionId {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value);
}

function ordered(value: unknown): value is readonly DistributionId[] {
  if (!Array.isArray(value) || value.length > MAX_DISTRIBUTIONS) return false;
  let previous = "";
  for (const id of value) {
    if (!distribution(id) || id <= previous) return false;
    previous = id;
  }
  return true;
}

async function decode(response: Response, profile: string): Promise<Preference> {
  if (response.status !== 200) throw new Error("Browser engine preferences unavailable");
  const result = readShape(await response.json(), { profile_scope: uuid, revision: uuid, enabled: ordered });
  if (!result.ok || result.value.profile_scope !== profile) throw new Error("Invalid browser engine preference");
  if (result.value.revision === NIL && result.value.enabled.length) throw new Error("Unversioned engine selection");
  return result.value;
}

const preference: Resource<Preference> = {
  owner: { id: "slicer" },
  key: [PATH],
  oneVisit: true,
  staleTime: 0,
  reportRefreshing: true,
  async read({ request, session }) {
    return decode(await request(PATH, { redirect: "error" }), session.access.profile);
  },
};

const save: Mutation<Preference, Outcome> = {
  owner: preference.owner,
  record: () => preference.key,
  async write(draft, { request, session }) {
    if (draft.profile_scope !== session.access.profile) return "stale";
    try {
      const response = await request(PATH, {
        method: "PUT",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(draft),
      });
      if (response.status === 412) return "stale";
      const saved = await decode(response, draft.profile_scope);
      if (saved.revision === draft.revision || saved.revision === NIL) return "unavailable";
      return saved.enabled.length === draft.enabled.length && saved.enabled.every((id, i) => id === draft.enabled[i])
        ? "saved"
        : "unavailable";
    } catch {
      // A dropped reply may still have committed. Never replay the old draft.
      return "unavailable";
    }
  },
  effects: (_, __, cache) => cache.invalidate(preference.key),
};

async function change(
  runtime: BrowserRuntime,
  row: Preference,
  id: DistributionId,
  enabled: boolean,
): Promise<Outcome> {
  // Start from the entire saved set, not just the distributions this device can see.
  const ids = new Set(row.enabled);
  if (enabled) ids.add(id);
  else ids.delete(id);
  if (!distribution(id) || ids.size > MAX_DISTRIBUTIONS) return "invalid";
  try {
    return await runtime.mutate(save, { ...row, enabled: [...ids].sort() });
  } catch (error) {
    if (error instanceof RuntimeError) return "stale";
    throw error;
  }
}

/** Settings and the plate picker share the runtime's profile-scoped read, never a package or a grant. */
export function watchBrowserEngines(runtime: BrowserRuntime, publish: (choices: EngineChoices) => void) {
  let current: EngineChoices | undefined;
  const watch = runtime.watch(preference, (value) => {
    current = undefined;
    if (value.status !== "ready") return publish({ status: value.status === "loading" ? "loading" : "unavailable" });
    if (value.refreshing) return publish({ status: "loading" });
    const row = value.data;
    const enabled = new Set(row.enabled);
    // Equal reads can share the cached row. Only the latest controls may submit a change.
    const choices: EngineChoices = {
      status: "ready",
      runtime,
      enabled,
      availability() {
        if (current !== choices) return undefined;
        const distributions = runtime.browserEngines;
        return distributions && { distributions, enabled };
      },
      async setEnabled(id, enabled) {
        return current === choices ? change(runtime, row, id, enabled) : "stale";
      },
    };
    current = choices;
    publish(choices);
  });
  return {
    retry: watch.retry,
    unsubscribe() {
      current = undefined;
      watch.unsubscribe();
    },
  };
}
