import type { Access, Resource } from "@prism3d/shared/runtime";
import { host, json, listOf, nullableText, record, SettingsReadError, text } from "../sign-in/session";

export interface Passkey {
  readonly id: string;
  readonly label: string;
  readonly created_at: string;
  readonly last_used_at: string | null;
}

export interface Person {
  readonly id: string;
  readonly name: string;
  readonly workshop_role: Access["role"];
  readonly suspended: boolean;
  readonly access_version: number;
  readonly printer_ids: readonly string[] | null;
  readonly sign_ins: readonly string[];
  readonly passkeys: readonly Passkey[];
}

export interface Invite {
  readonly id: string;
  readonly created_at: string;
  readonly expires_at: string;
}

/** The creation response supplies the secret once, not the roster's creation timestamp. */
export interface NewInvite {
  readonly id: string;
  readonly code: string;
  readonly expires_at: string;
}

export interface PersonalCode {
  readonly code: string;
  readonly expires_at: string | null;
}

export interface Roster {
  readonly you: string;
  readonly people: readonly Person[];
  readonly invites: readonly Invite[];
}

function passkey(value: unknown): value is Passkey {
  return (
    record(value) &&
    text(value["id"]) &&
    text(value["label"]) &&
    text(value["created_at"]) &&
    nullableText(value["last_used_at"])
  );
}

function person(value: unknown): value is Person {
  return (
    record(value) &&
    text(value["id"]) &&
    text(value["name"]) &&
    validGrants(value) &&
    listOf(value["sign_ins"], text) &&
    listOf(value["passkeys"], passkey)
  );
}

function validGrants(value: Record<string, unknown>) {
  const role = value["workshop_role"];
  const printers = value["printer_ids"];
  const version = value["access_version"];
  return (
    (role === "admin" || role === "user") &&
    typeof value["suspended"] === "boolean" &&
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    version >= 0 &&
    (printers === null || listOf(printers, text))
  );
}

function invite(value: unknown): value is Invite {
  return record(value) && text(value["id"]) && text(value["created_at"]) && text(value["expires_at"]);
}

export function newInvite(value: unknown): value is NewInvite {
  return record(value) && text(value["id"]) && text(value["code"]) && text(value["expires_at"]);
}

export function personalCode(value: unknown): value is PersonalCode {
  return record(value) && text(value["code"]) && nullableText(value["expires_at"]);
}

function decodeRoster(value: unknown) {
  if (!record(value) || !listOf(value["people"], person) || !listOf(value["invites"], invite)) {
    throw new Error("Invalid people list");
  }
  return { you: value["you"], people: value["people"], invites: value["invites"] };
}

function visibleRoster(packet: ReturnType<typeof decodeRoster>, access: Access, ownOnly: boolean): Roster {
  if (packet.you !== access.profile) throw new SettingsReadError(401);
  const you = access.profile;
  const own = packet.people.find(({ id }) => id === you);
  if (ownOnly || access.role !== "admin") return { you, people: own ? [own] : [], invites: [] };

  // Other profiles' sign-in methods do not belong in this element or its cached record.
  const people = packet.people.map((person) =>
    person.id === you ? person : { ...person, sign_ins: [], passkeys: [] },
  );
  return { you, people, invites: packet.invites };
}

function people(ownOnly: boolean): Resource<Roster> {
  return {
    owner: host,
    key: ownOnly ? ["people", "self"] : ["people"],
    reportRefreshing: !ownOnly,
    async read({ request, session }) {
      const response = await request(ownOnly ? "people?scope=self" : "people");
      if (!response.ok) throw new SettingsReadError(response.status);
      return visibleRoster(decodeRoster(await json(response)), session.access, ownOnly);
    },
  };
}

export const roster = people(false);
export const ownProfile = people(true);

export const day = (time: string) =>
  new Date(time).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

export const until = (time: string) =>
  new Date(time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

export function signsInWith(person: Person) {
  const count = person.passkeys.length;
  const ways = [...(count ? [count === 1 ? "a passkey" : `${count} passkeys`] : []), ...person.sign_ins];
  return ways.length ? `Signs in with ${ways.join(", ")}` : "No passkeys or workshop-configured sign-in methods.";
}
