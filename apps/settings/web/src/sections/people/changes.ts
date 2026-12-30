import type { Access, Mutation, RequestContext } from "@prism3d/shared/runtime";
import { browsers } from "../browsers/api";
import { host, json, record } from "../sign-in/session";
import { type NewInvite, newInvite, ownProfile, type PersonalCode, personalCode, type Roster, roster } from "./roster";

interface ReviewedProfile {
  readonly id: string;
  readonly name: string;
  readonly version: number;
}

export interface ProfileRemoval extends ReviewedProfile {
  readonly target: "profile";
}

type Removal = ProfileRemoval | { readonly target: "invite" | "passkey"; readonly id: string };

export interface AccessChange extends ReviewedProfile {
  readonly kind: "access";
  readonly own: boolean;
  readonly role: Access["role"];
  readonly suspended: boolean;
  readonly printerIds: readonly string[] | null;
}

type IssueChange =
  { readonly kind: "invite" } | { readonly kind: "device" } | { readonly kind: "recovery"; readonly id: string };

export type Change =
  | IssueChange
  | ({ readonly kind: "remove"; readonly list: Roster } & Removal)
  | { readonly kind: "rename"; readonly id: string; readonly label: string }
  | AccessChange;

export const messages = {
  unchanged: "Nothing was changed. Try again.",
  unconfirmed: "The connection dropped, so the change could not be confirmed. The list shows what was saved.",
  last_passkey: "Add another passkey before removing this one.",
  bad_label: "A passkey's name needs 1 to 60 characters.",
  unread_invite:
    "The invitation was made, but its details couldn’t be shown. Check People and withdraw it before making another.",
  invite_unconfirmed: "The workshop didn’t confirm creation. The invitation may be pending.",
  withdraw_unconfirmed: "The workshop didn’t confirm withdrawal. The invitation may still work.",
  unread_code: "The code was made, but it could not be shown. Make another.",
  fresh_sign_in: "Sign out, then sign in again with your passkey and choose Remember this browser.",
};

export type Notice = { readonly code: keyof typeof messages; readonly message: string };
type ProfileChange = AccessChange | ProfileRemoval;
export interface ProfileProblem {
  readonly kind: "problem";
  readonly code: "stale_access" | "last_admin" | "denied" | "unconfirmed";
  readonly operation: "access" | "removal";
  readonly own: boolean;
  readonly id: string;
  readonly name: string;
}

export type Result =
  | ProfileProblem
  | { readonly kind: "done" | "sign-in" | "reload" }
  | { readonly kind: "notice"; readonly notice: Notice; readonly reload?: boolean }
  | { readonly kind: "invite"; readonly data: NewInvite }
  | { readonly kind: "code"; readonly data: PersonalCode };

function notice(code: keyof typeof messages, reload = false): Result {
  return { kind: "notice", notice: { code, message: messages[code] }, reload };
}

export function unknownChange(change: Change): Result {
  if (change.kind === "access" || (change.kind === "remove" && change.target === "profile"))
    return problem(change, "unconfirmed");
  if (change.kind === "invite") return notice("invite_unconfirmed", true);
  if (change.kind === "remove" && change.target === "invite") return notice("withdraw_unconfirmed", true);
  return notice("unchanged");
}

function command(change: Change): [string, Omit<RequestInit, "signal" | "credentials">] {
  const id = "id" in change ? encodeURIComponent(change.id) : "";
  const headers = { "Content-Type": "application/json" };
  switch (change.kind) {
    case "invite":
      return ["people/invites", { method: "POST", mode: "same-origin", redirect: "error" }];
    case "device":
      return ["people/device-code", { method: "POST" }];
    case "recovery":
      return [`people/${id}/recovery-code`, { method: "POST" }];
    case "remove": {
      if (change.target === "profile") return [`people/${id}?version=${change.version}`, { method: "DELETE" }];
      if (change.target === "invite")
        return [`people/invites/${id}`, { method: "DELETE", mode: "same-origin", redirect: "error" }];
      return [`people/passkeys/${id}`, { method: "DELETE" }];
    }
    case "rename":
      return [`people/passkeys/${id}`, { method: "PATCH", headers, body: JSON.stringify({ label: change.label }) }];
    case "access":
      return [
        `people/${id}/access`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            role: change.role,
            version: change.version,
            suspended: change.suspended,
            printer_ids: change.role === "user" ? change.printerIds : undefined,
          }),
        },
      ];
    default:
      return change satisfies never;
  }
}

async function issueCode(change: IssueChange, response: Response): Promise<Result> {
  if (response.status === 403) return notice("fresh_sign_in");
  if (change.kind === "invite") {
    if (response.status !== 201) return unknownChange(change);
    const data = await newInvite(response, window.location);
    return data ? { kind: "invite", data } : notice("unread_invite", true);
  }
  if (response.status === 404) return { kind: "reload" };
  if (response.status !== 201) return notice("unchanged");
  const data = await json(response);
  return personalCode(data) ? { kind: "code", data } : notice("unread_code");
}

async function write(change: Change, { request }: RequestContext): Promise<Result> {
  const [path, init] = command(change);
  const response = await request(path, init).catch(() => null);
  if (response?.status === 401) return { kind: "sign-in" };
  if (change.kind === "access") {
    if (response?.status === 204) return { kind: change.own ? "sign-in" : "done" };
    return profileProblem(response, change);
  }
  if (change.kind === "remove") return removed(response, change);
  if (!response && change.kind === "invite") return unknownChange(change);
  if (!response) return notice("unconfirmed", true);
  if (change.kind === "rename") return renamed(response.status);
  return issueCode(change, response);
}

function problem(change: ProfileChange, code: ProfileProblem["code"]): ProfileProblem {
  const { id, name } = change;
  const operation = "target" in change ? "removal" : "access";
  return { kind: "problem", operation, code, id, name, own: "own" in change && change.own };
}

async function removed(response: Response | null, change: Removal): Promise<Result> {
  const status = response?.status;
  if (status === 204 || status === 404) return { kind: "done" };
  if (change.target === "profile") return profileProblem(response, change);
  if (status === 403) return notice("fresh_sign_in");
  if (change.target === "invite") return notice("withdraw_unconfirmed", true);
  if (!status) return notice("unconfirmed", true);
  if (status === 409) return notice("last_passkey");
  return notice("unchanged");
}

async function profileProblem(response: Response | null, change: ProfileChange) {
  if (response?.status === 403) return problem(change, "denied");
  if (response?.status === 409) {
    const data = await json(response);
    const code = record(data) && data["code"];
    if (code === "stale_access" || code === "last_admin") return problem(change, code);
  }
  return problem(change, "unconfirmed");
}

function renamed(status: number): Result {
  if (status === 204) return { kind: "done" };
  if (status === 400) return notice("bad_label");
  if (status === 403) return notice("fresh_sign_in");
  return status === 404 ? { kind: "reload" } : notice("unchanged", true);
}

function without(list: Roster, target: Removal["target"], id: string): Roster {
  if (target === "invite") return { ...list, invites: list.invites.filter((open) => open.id !== id) };
  if (target === "profile") return { ...list, people: list.people.filter((person) => person.id !== id) };
  return {
    ...list,
    people: list.people.map((person) => ({
      ...person,
      passkeys: person.passkeys.filter((passkey) => passkey.id !== id),
    })),
  };
}

export const changeRoster: Mutation<Change, Result> = {
  owner: host,
  transient: true,
  record: () => roster.key,
  write,
  effects(result, change, cache) {
    if (result.kind === "done" && change.kind === "remove") {
      // A confirmed deletion stays gone even if the follow-up read fails.
      const target = change.target === "passkey" ? ownProfile : roster;
      cache.replace(target, without(change.list, change.target, change.id));
    }
    if (!needsRefresh(result)) return;
    cache.invalidate(roster.key);
    // A passkey's label and the sessions it established also appear in Your sign-in.
    if (change.kind === "rename" || (change.kind === "remove" && change.target === "passkey")) {
      cache.invalidate(browsers.key);
    }
  },
};

function needsRefresh(result: Result) {
  if (result.kind === "problem") return result.code !== "unconfirmed";
  return result.kind === "notice" ? result.reload === true : ["done", "invite", "reload"].includes(result.kind);
}
