import { html, nothing } from "lit";
import type { AccessChange } from "./changes";
import type { Review } from "./confirmation";
import type { Printer } from "./grants";
import type { Person } from "./roster";

export const allPrinters = "All local printers, including future printers";

export function accessReview(
  person: Person,
  change: AccessChange,
  { hasPrinters, hasQueue }: { hasPrinters: boolean; hasQueue: boolean },
  printers: readonly Printer[] | undefined,
): Review {
  return {
    subject: change,
    title: `Review access for ${person.name}`,
    detail: html`<span class="settings-page-people-review">
      ${accessSummary(person, hasPrinters, printers)}
      ${summary("Proposed access", change, hasPrinters, printers)}
      ${consequences(person, change, hasQueue)}
    </span>`,
  };
}

export function accessSummary(person: Person, hasPrinters: boolean, printers?: readonly Printer[]) {
  return summary(
    "Current access",
    { role: person.workshop_role, suspended: person.suspended, printerIds: person.printer_ids },
    hasPrinters,
    printers,
  );
}

function printerScope(ids: Person["printer_ids"]) {
  if (ids === null) return "all";
  return ids.length ? "selected" : "none";
}

function summary(
  label: string,
  { role, suspended, printerIds }: Pick<AccessChange, "role" | "suspended" | "printerIds">,
  hasPrinters: boolean,
  printers: readonly Printer[] | undefined,
) {
  const roleName = role === "admin" ? "Admin" : "User";
  const ids = suspended ? [] : role === "admin" ? null : printerIds;
  return html`<span class="settings-page-people-access" role="group" aria-label=${label}
      data-role=${suspended ? "suspended" : role} data-scope=${hasPrinters ? printerScope(ids) : nothing}>
    ${label}
    <span class="settings-page-people-access-value">${suspended ? `Suspended · ${roleName}` : roleName}</span>
    ${hasPrinters ? html`<span class="settings-page-people-access-value">${printerSummary(ids, suspended, printers)}</span>` : nothing}
  </span>`;
}

function printerSummary(ids: Person["printer_ids"], suspended: boolean, printers: readonly Printer[] | undefined) {
  if (suspended) return "No printer access while suspended";
  if (ids === null) return allPrinters;
  if (!ids.length) return "No printer operation · monitoring only";
  if (!printers) return `Selected printers · ${ids.length}`;
  const names = new Map(printers.map(({ id, name }) => [id, name]));
  return html`Only these printers: <strong>${ids.map((id) => names.get(id) ?? "Unlisted printer").join(", ")}</strong>. No future printers.`;
}

function roleChange(person: Person, change: AccessChange) {
  if (change.suspended) {
    return html`<span role="note" data-consequence="suspend">${change.own ? "You" : change.name} can’t sign in until an Admin restores access. The profile and sign-in methods are kept.</span>`;
  }
  if (person.workshop_role === change.role) return roleEffect(change, change.role);
  return roleEffect(change, change.role === "admin" ? "promote" : "demote");
}

function consequences(person: Person, change: AccessChange, hasQueue: boolean) {
  const { own, name, suspended } = change;
  if (person.suspended) {
    return html`<span role="note" data-consequence="restore">${name} can sign in again with only the access shown above.</span>
      ${roleEffect(change, change.role)}
      <span role="note" data-consequence="fresh-sign-in">${name} must sign in again on each browser. Earlier sessions, approvals, invitations and codes stay revoked.</span>`;
  }
  const target = own ? "you" : name;
  return html`
    ${roleChange(person, change)}
    <span role="note" data-consequence=${own ? "end-own-sessions" : "end-sessions"}>
      Saving signs ${target} out of every browser immediately.
      ${suspended ? nothing : "A new sign-in is required."}
    </span>
    <span role="note" data-consequence="revoke-approvals-and-codes">Approvals tied to the old grant stop. Invitations and access codes issued by or for ${target} are revoked.</span>
    ${
      hasQueue
        ? html`<span role="note" data-consequence="hold-work">Pending work is held for an Admin to review. Running machines aren’t stopped.</span>`
        : nothing
    }`;
}

function roleEffect({ name, own, role }: AccessChange, effect: "promote" | "demote" | "admin" | "user") {
  return html`<span role="note" data-consequence=${effect}>
    ${own ? "You" : name} ${role === "admin" ? "can manage people, invitations and shared settings." : "can’t manage people, invitations or shared settings."}
  </span>`;
}
