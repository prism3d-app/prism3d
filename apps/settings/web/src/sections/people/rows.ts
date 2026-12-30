import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing, type TemplateResult } from "lit";
import { learnMore, settingHelp } from "../../../../../../shared/web/src/help/controls";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import { settingsHelp } from "../../../manifest.json";
import "../browsers/section";
import type { Notice } from "./changes";
import "./linked-accounts";
import {
  day,
  type Invite,
  type Passkey,
  type Person,
  type PersonalCode,
  type Roster,
  signsInWith,
  until,
} from "./roster";

interface PersonRow {
  readonly person: Person;
  readonly own: boolean;
  readonly admin: boolean;
  readonly divider: boolean;
  readonly busy: boolean;
  readonly grants: TemplateResult | typeof nothing;
  readonly personal:
    | { settings: SectionContext | undefined; runtime: BrowserRuntime | undefined; remembered: boolean }
    | undefined;
  readonly passkeys: Omit<Passkeys, "person" | "busy" | "remembered">;
  readonly remove: (event: Event) => void;
  readonly device: () => void;
  readonly recovery: () => void;
}

export function personRow(row: PersonRow) {
  const { person, divider, grants, passkeys, busy, personal } = row;
  return html`<article class="provider settings-page-people-row ${divider ? "settings-page-people-divider" : ""}" aria-label=${person.name}>
    ${
      personal
        ? html`<settings-browsers .summary=${true} class="settings-page-browsers-summary"
            .settings=${personal.settings} .runtime=${personal.runtime}></settings-browsers>`
        : nothing
    }
    ${personSummary(row)}
    ${personActions(row)}
    ${grants}
    ${personal ? ownPasskeys({ ...passkeys, person, busy, remembered: personal.remembered }) : nothing}
    ${
      personal
        ? html`<settings-linked-accounts class="settings-page-linked-accounts-slot"
          .settings=${personal.settings} .runtime=${personal.runtime}></settings-linked-accounts>`
        : nothing
    }
  </article>`;
}

function personSummary({ person, own, personal }: PersonRow) {
  const role = person.suspended ? "Suspended" : person.workshop_role === "admin" ? "Admin" : "User";
  if (personal)
    return html`<p class="quiet" id=${person.passkeys.length ? nothing : "passkeys"} tabindex="-1">
    ${signsInWith(person)}</p>`;
  return html`
    <div>
      <p class="provider-name">${person.name}${own ? html`<span class="settings-page-people-you"> · You</span>` : nothing}
        <span class="settings-page-people-role">${role}</span></p>
      <p>${own ? "Passkeys and linked accounts" : "Personal sign-in methods are private."}</p>
    </div>`;
}

function personActions(row: PersonRow) {
  const { own, personal, admin, busy, remove } = row;
  if (personal) return personalActions(row, personal.remembered);
  if (!admin) return nothing;
  return html`<div class="settings-page-people-row-actions">
    ${own ? html`<a class="link-chip" href="/settings?view=your-sign-in">Your sign-in</a>` : nothing}
    <button type="button" class="secondary" ?disabled=${busy} @click=${remove}>Remove</button>
  </div>`;
}

function personalActions({ busy, device, recovery }: PersonRow, remembered: boolean) {
  if (!remembered) {
    return html`<p class="quiet" role="note" data-code="remembered_required">
      To manage passkeys or recovery, sign in with a passkey on a remembered browser.</p>`;
  }
  return html`<div class="settings-page-people-row-actions">
    <button type="button" class="secondary" ?disabled=${busy} @click=${device}>Add a device</button>
    <span class="settings-page-people-recovery"><button type="button" class="secondary" ?disabled=${busy} @click=${recovery}>Recovery code</button>${settingHelp("Account recovery", "Making a code replaces your previous code. Using it replaces all your passkeys and signs you out elsewhere.", settingsHelp["account-recovery"])}</span>
  </div>`;
}

function inviteRow(invite: Invite, busy: boolean, withdraw: () => void) {
  return html`<article class="provider settings-page-people-row settings-page-people-divider" aria-label="Invite code">
    <div><p class="provider-name">Invite code</p><p>Made ${day(invite.created_at)} · ends ${day(invite.expires_at)}</p></div>
    <div class="settings-page-people-row-actions">
      <button type="button" class="secondary" ?disabled=${busy} @click=${withdraw}>Withdraw</button>
    </div>
  </article>`;
}

export function rosterRows(
  list: Roster,
  person: (person: Person, index: number) => TemplateResult,
  busy: boolean,
  withdraw: (id: string) => void,
) {
  return html`<div class="providers settings-page-people-rows">
    ${list.people.map(person)}
    ${list.invites.map((invite) => inviteRow(invite, busy, () => withdraw(invite.id)))}
  </div>`;
}

export function peopleCard(
  personal: boolean,
  list: Roster | undefined,
  failed: boolean,
  notice: Notice | undefined,
  contents: TemplateResult | typeof nothing,
) {
  const id = personal ? "your-sign-in" : "people";
  const own = list?.people.find(({ id }) => id === list.you);
  return html`<section class="settings-page-card ${id}" id=${id} tabindex="-1" aria-labelledby="settings-people-heading">
    ${personal ? personalHeading(own) : heading()}
    ${warning(failed, !!list, notice, personal)}
    ${contents}
  </section>`;
}

function heading() {
  return html`<header class="section-head settings-page-card-head">
    <div class="settings-page-heading-row"><h2 class="settings-page-card-title" id="settings-people-heading">People</h2>
      <span class="settings-page-scope">Workshop</span></div>
    <p>Invite Users and manage access. Only a profile’s owner can manage its sign-in methods.</p>
    ${learnMore(settingsHelp.people)}
  </header>`;
}

function personalHeading(person: Person | undefined) {
  const role = person?.workshop_role === "admin" ? "Admin" : "User";
  return html`<header class="section-head settings-page-card-head">
    <div class="settings-page-heading-row"><h2 class="settings-page-card-title" id="settings-people-heading">
      ${person ? `${person.name} · Your sign-in` : "Your sign-in"}
    </h2><span class="settings-page-scope">Your profile</span></div>
    ${person ? html`<p>${role} in this workshop. Your display name is not a sign-in name.</p>` : nothing}
    ${learnMore(settingsHelp.people)}
  </header>`;
}

function warning(failed: boolean, stale: boolean, notice: Notice | undefined, personal: boolean) {
  return html`
    ${
      failed
        ? html`<p class="banner" role="alert" data-code="unread">
      ${personal ? "Your sign-in details" : "People"} could not be read. Reload to try again.
      ${stale ? "The list below may be out of date." : ""}</p>`
        : nothing
    }
    ${notice ? html`<p class="banner" role="alert" data-code=${notice.code}>${notice.message}</p>` : nothing}`;
}

export function issuedCode(code: PersonalCode, dismiss: () => void) {
  return html`<div class="settings-page-people-code" role="status" data-code=${code.expires_at ? "device" : "recovery"}>
    <p>${
      code.expires_at
        ? `Enter this code on your new device. It works once, until ${until(code.expires_at)}.`
        : "Save this recovery code offline. It replaces your previous code. Using it replaces all passkeys and signs out your other sessions."
    }
      Enter it under Adding a device? on the sign-in page. It will not be shown again.</p>
    <code class="settings-page-people-code-value">${code.code}</code>
    <button type="button" class="secondary" @click=${dismiss}>Done</button>
  </div>`;
}

interface Passkeys {
  readonly person: Person;
  readonly editing: ReadonlyMap<string, string>;
  readonly busy: boolean;
  readonly remembered: boolean;
  readonly edit: (id: string, draft: string | undefined) => void;
  readonly rename: (id: string, label: string) => void;
  readonly remove: (event: Event, passkey: Passkey) => void;
}

function ownPasskeys(props: Passkeys) {
  const { person } = props;
  if (!person.passkeys.length) return nothing;
  return html`<ul id="passkeys" tabindex="-1" class="settings-page-people-passkeys" aria-label="${person.name}'s passkeys">
    ${person.passkeys.map((passkey) => {
      const draft = props.editing.get(passkey.id);
      return html`<li class="settings-page-people-passkey" aria-label=${passkey.label}>
        ${draft === undefined ? passkeyDetails(passkey, props) : renameForm(passkey.id, draft, props)}
      </li>`;
    })}
  </ul>`;
}

function renameForm(id: string, draft: string, { busy, edit, rename }: Passkeys) {
  const submit = (event: Event) => {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement)) return;
    const value = new FormData(event.currentTarget).get("label");
    if (typeof value === "string") rename(id, value.trim());
  };
  const changed = (event: Event) => {
    if (event.currentTarget instanceof HTMLInputElement) edit(id, event.currentTarget.value);
  };
  return html`<form class="settings-page-people-rename" @submit=${submit}>
    <label class="settings-page-people-rename-label">Passkey name
      <input name="label" .value=${draft} @input=${changed} required maxlength="60" autocomplete="off">
    </label>
    <div class="settings-page-people-row-actions">
      <button type="submit" ?disabled=${busy}>Save</button>
      <button type="button" class="secondary" ?disabled=${busy} @click=${() => edit(id, undefined)}>Cancel</button>
    </div>
  </form>`;
}

function passkeyDetails(passkey: Passkey, { busy, edit, remove, person, remembered }: Passkeys) {
  const used = passkey.last_used_at ? `last used ${day(passkey.last_used_at)}` : "not used yet";
  return html`
    <div><p class="provider-name">${passkey.label}</p><p class="settings-page-people-passkey-detail">
      Added ${day(passkey.created_at)} · ${used}</p></div>
    ${
      remembered
        ? html`<div class="settings-page-people-row-actions">
      <button type="button" class="secondary" ?disabled=${busy} @click=${() => edit(passkey.id, passkey.label)}>Rename</button>
      ${
        person.passkeys.length > 1
          ? html`<button type="button" class="secondary" ?disabled=${busy} @click=${(event: Event) => remove(event, passkey)}>
            Remove</button>`
          : nothing
      }
    </div>`
        : nothing
    }`;
}
