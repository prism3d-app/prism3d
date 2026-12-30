import type { Access, Mutation, RequestContext } from "@prism3d/shared/runtime";
import { browsers } from "../browsers/api";
import { host, json, refusal } from "../sign-in/session";
import { type NewInvite, newInvite, ownProfile, type PersonalCode, personalCode, type Roster, roster } from "./roster";

export type Target = "profile" | "invite" | "passkey";

type IssueChange =
  { readonly kind: "invite" } | { readonly kind: "device" } | { readonly kind: "recovery"; readonly id: string };

export type Change =
  | IssueChange
  | { readonly kind: "remove"; readonly id: string; readonly target: Target; readonly list: Roster }
  | { readonly kind: "rename"; readonly id: string; readonly label: string }
  | {
      readonly kind: "access";
      readonly id: string;
      readonly own: boolean;
      readonly version: number;
      readonly role: Access["role"];
      readonly suspended: boolean;
      readonly printerIds: readonly string[] | null;
    };

export const messages = {
  unchanged: "Nothing was changed. Try again.",
  unconfirmed: "The connection dropped, so the change could not be confirmed. The list shows what was saved.",
  last_profile: "Keep at least one Admin who can sign in. Promote another person first.",
  last_passkey: "Add another passkey before removing this one.",
  bad_label: "A passkey's name needs 1 to 60 characters.",
  unread_invite: "The invite was made, but its code could not be shown. Withdraw it and make another.",
  unread_code: "The code was made, but it could not be shown. Make another.",
  fresh_sign_in: "Sign out, then sign in again with your passkey and choose Remember this browser.",
  access_unconfirmed: "Could not confirm access. Reload to check what was saved.",
};

export type Notice = { readonly code: keyof typeof messages | "conflict"; readonly message: string };
export type Result =
  | { readonly kind: "done" | "sign-in" | "reload" }
  | { readonly kind: "notice"; readonly notice: Notice; readonly reload?: boolean }
  | { readonly kind: "invite"; readonly data: NewInvite }
  | { readonly kind: "code"; readonly data: PersonalCode };

function notice(code: keyof typeof messages, reload = false): Result {
  return { kind: "notice", notice: { code, message: messages[code] }, reload };
}

export function unknownChange() {
  return notice("unchanged");
}

function command(change: Change): [string, Omit<RequestInit, "signal" | "credentials">] {
  const id = "id" in change ? encodeURIComponent(change.id) : "";
  const headers = { "Content-Type": "application/json" };
  switch (change.kind) {
    case "invite":
      return ["people/invites", { method: "POST" }];
    case "device":
      return ["people/device-code", { method: "POST" }];
    case "recovery":
      return [`people/${id}/recovery-code`, { method: "POST" }];
    case "remove": {
      const prefix = { profile: "people", invite: "people/invites", passkey: "people/passkeys" };
      return [`${prefix[change.target]}/${id}`, { method: "DELETE" }];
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

async function saveAccess(change: Extract<Change, { kind: "access" }>, response: Response | null): Promise<Result> {
  if (response?.status === 204) return { kind: change.own ? "sign-in" : "done" };
  if (response?.status === 409) {
    const message = await refusal(response, "Access changed. Review the latest settings.");
    return { kind: "notice", notice: { code: "conflict", message }, reload: true };
  }
  return notice("access_unconfirmed");
}

async function issueCode(change: IssueChange, response: Response): Promise<Result> {
  if (response.status === 201) return issued(change, await json(response));
  if (change.kind === "invite") return notice("unchanged");
  if (response.status === 403) return notice("fresh_sign_in");
  if (response.status === 404) return { kind: "reload" };
  return notice("unchanged");
}

function issued(change: IssueChange, data: unknown): Result {
  if (change.kind === "invite") {
    return newInvite(data) ? { kind: "invite", data } : notice("unread_invite", true);
  }
  return personalCode(data) ? { kind: "code", data } : notice("unread_code");
}

async function write(change: Change, { request }: RequestContext): Promise<Result> {
  const [path, init] = command(change);
  const response = await request(path, init).catch(() => null);
  if (response?.status === 401) return { kind: "sign-in" };
  if (change.kind === "access") return saveAccess(change, response);
  if (!response) return notice("unconfirmed", true);
  if (change.kind === "remove") return removed(response.status, change.target);
  if (change.kind === "rename") return renamed(response.status);
  return issueCode(change, response);
}

function removed(status: number, target: Target): Result {
  if (status === 204 || status === 404) return { kind: "done" };
  if (status === 409) return notice(target === "passkey" ? "last_passkey" : "last_profile");
  if (status === 403 && target === "passkey") return notice("fresh_sign_in");
  return notice("unchanged");
}

function renamed(status: number): Result {
  if (status === 204) return { kind: "done" };
  if (status === 400) return notice("bad_label");
  if (status === 403) return notice("fresh_sign_in");
  return status === 404 ? { kind: "reload" } : notice("unchanged", true);
}

function without(list: Roster, target: Target, id: string): Roster {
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
  return result.kind === "notice" ? result.reload === true : ["done", "invite", "reload"].includes(result.kind);
}
