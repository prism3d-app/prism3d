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
  readonly link: string | null;
  readonly expires_at: string;
  readonly deadline: number;
}

export interface PersonalCode {
  readonly code: string;
  readonly expires_at: string | null;
}

export interface Roster {
  readonly you: string;
  readonly people: readonly Person[];
  readonly invites: readonly (Invite & { readonly deadline: number })[];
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
  return record(value) && text(value["id"]) && timestamp(value["created_at"]) && timestamp(value["expires_at"]);
}

function timestamp(value: unknown): value is string {
  return text(value) && Number.isFinite(Date.parse(value));
}

/** Translate Host deadlines to the local clock for hiding stale UI, never for authorizing use. */
function clockOffset(response: Response) {
  const server = Date.parse(response.headers.get("Date") ?? "");
  return Number.isFinite(server) ? Date.now() - server : 0;
}

type WorkshopLocation = Pick<Location, "origin" | "protocol" | "hostname">;

function workshopLink(link: string | null, code: string, { origin, protocol, hostname }: WorkshopLocation) {
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  if (protocol !== "https:" && !(protocol === "http:" && local)) return null;
  // Compare the original bytes, not a normalized pathname, and only ever return the Host's value.
  return link?.startsWith(origin) && link.slice(origin.length) === `/login/invite#${code}` ? link : null;
}

export async function newInvite(response: Response, workshop: WorkshopLocation): Promise<NewInvite | undefined> {
  const offset = clockOffset(response);
  const value = await json(response);
  if (!record(value)) return;
  const { id, code, link, expires_at } = value;
  if (!text(id) || !id || !text(code) || !/^[A-Za-z0-9_-]+$/.test(code)) return;
  if (!nullableText(link) || !timestamp(expires_at)) return;
  return { id, code, link: workshopLink(link, code, workshop), expires_at, deadline: Date.parse(expires_at) + offset };
}

export function personalCode(value: unknown): value is PersonalCode {
  return record(value) && text(value["code"]) && nullableText(value["expires_at"]);
}

function decodeRoster(value: unknown, offset: number) {
  if (!record(value) || !listOf(value["people"], person) || !listOf(value["invites"], invite)) {
    throw new Error("Invalid people list");
  }
  // Never retain extra fields from the wire (in particular, no invitation secrets or recipient metadata).
  const invites = value["invites"].map(({ id, created_at, expires_at }) => ({
    id,
    created_at,
    expires_at,
    deadline: Date.parse(expires_at) + offset,
  }));
  return { you: value["you"], people: value["people"], invites };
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
      const offset = clockOffset(response);
      return visibleRoster(decodeRoster(await json(response), offset), session.access, ownOnly);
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
