import type { Mutation, Resource } from "@prism3d/shared/runtime";
import { host, json, listOf, record, SettingsReadError, text } from "../sign-in/session";

type BrowserId = string;

export interface Browser {
  readonly id: BrowserId;
  readonly mode: "personal" | "shared";
  readonly label: string;
  readonly created_at: string;
  readonly deadline: string;
}

export interface BrowserList {
  readonly current: Browser;
  readonly others: readonly Browser[];
}

function instant(value: unknown): value is string {
  return text(value) && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));
}

function browserId(value: unknown): value is BrowserId {
  return text(value) && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function browser(value: unknown): value is Browser {
  if (!record(value)) return false;
  const { id, mode, label, created_at, deadline } = value;
  return (
    browserId(id) &&
    (mode === "personal" || mode === "shared") &&
    text(label) &&
    label.trim() !== "" &&
    instant(created_at) &&
    instant(deadline)
  );
}

const PATH = "session/browsers";

export const browsers: Resource<BrowserList> = {
  owner: host,
  key: [PATH],
  oneVisit: true,
  reportRefreshing: true,
  async read({ request, session }) {
    const response = await request(PATH);
    if (!response.ok) throw new SettingsReadError(response.status);
    const data = await json(response);
    if (!record(data) || !browser(data["current"])) throw new Error("Invalid current browser");
    const { current, others } = data;
    if (current.mode === "shared") return { current, others: [] };
    if (!session.remembered || !listOf(others, browser)) throw new Error("Invalid browser list");
    // Never offer the current session or an ambiguous target, even on a malformed reply.
    const ids = new Set([current, ...others].map(({ id }) => id.toLowerCase()));
    if (ids.size !== others.length + 1) throw new Error("Duplicate browser");
    return { current, others };
  },
};

export type Target = { readonly scope: "one"; readonly browser: Browser } | { readonly scope: "all" };

export interface Review {
  readonly list: BrowserList;
  readonly target: Target;
}

export type Outcome = "signed_out_one" | "signed_out_all" | "lost" | "fresh_sign_in" | "changed" | "unconfirmed";

async function refusal(response: Response | null): Promise<Outcome> {
  if (!response) return "unconfirmed";
  if (response.status === 401) return "lost";
  const body = await json(response);
  if (!record(body)) return "unconfirmed";
  if (response.status === 403 && body["code"] === "fresh_sign_in") return "fresh_sign_in";
  if (response.status === 409 && body["code"] === "browser_list_changed") return "changed";
  return "unconfirmed";
}

export const revoke: Mutation<Review, Outcome> = {
  owner: host,
  record: () => browsers.key,
  transient: true,
  async write({ list, target }, { request }) {
    const current = list.current.id;
    const body =
      target.scope === "one"
        ? { current, scope: target.scope, id: target.browser.id }
        : { current, scope: target.scope, ids: list.others.map(({ id }) => id) };
    const response = await request(`${PATH}/revoke`, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Prism3D-Session-Action": "sign-out-others" },
      body: JSON.stringify(body),
    }).catch(() => null);
    if (response?.status === 204) return target.scope === "one" ? "signed_out_one" : "signed_out_all";
    return refusal(response);
  },
  effects(outcome, _review, cache) {
    if (outcome !== "lost" && outcome !== "fresh_sign_in") cache.invalidate(browsers.key);
  },
};
