import type { ReadValue, Resource } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { host, json, listOf, record, SettingsReadError, text } from "../sign-in/session";
import { accessReview, allPrinters } from "./access-review";
import type { AccessChange } from "./changes";
import type { Review } from "./confirmation";
import type { Person } from "./roster";

export interface Printer {
  readonly id: string;
  readonly name: string;
}

export const printerList: Resource<readonly Printer[]> = {
  // The collection root is `/api/printers` (no slash), outside the printers subresource base.
  owner: host,
  key: ["printers", "access-choices"],
  staleTime: 0,
  reportRefreshing: true,
  async read({ request }) {
    const response = await request("printers");
    if (!response.ok) throw new SettingsReadError(response.status);
    const value = await json(response);
    if (!listOf(value, isPrinter) || new Set(value.map(({ id }) => id)).size !== value.length)
      throw new Error("Invalid printer list");
    return value.map(({ id, name }) => ({ id, name }));
  },
};

function isPrinter(value: unknown): value is Printer {
  return record(value) && text(value["id"]) && !!value["id"].trim() && text(value["name"]) && !!value["name"].trim();
}

type Scope = "choose" | "all" | "none" | readonly string[];

export interface Draft {
  readonly version: number;
  readonly currentSubset: boolean;
  selection: Person["workshop_role"] | "suspended";
  scope: Scope;
}

export function draftFor(person: Person, hasPrinters: boolean): Draft {
  const ids = person.printer_ids;
  const user = hasPrinters && !person.suspended && person.workshop_role === "user";
  return {
    selection: person.suspended ? "suspended" : person.workshop_role,
    currentSubset: user && !!ids?.length,
    scope: !user ? "choose" : ids === null ? "all" : ids.length ? ids : "none",
    version: person.access_version,
  };
}

interface Controls {
  readonly busy: boolean;
  readonly hasPrinters: boolean;
  readonly hasQueue: boolean;
  readonly standaloneFilament: boolean;
  readonly printers: ReadValue<readonly Printer[]> | undefined;
  readonly changed: () => void;
  readonly review: (event: Event, question: Review) => void;
}

interface Editor extends Controls {
  readonly person: Person;
  readonly own: boolean;
  readonly draft: Draft;
  readonly close: () => void;
}

export function grantView(person: Person, own: boolean, state: Controls & { readonly drafts: Map<string, Draft> }) {
  const draft = state.drafts.get(person.id);
  if (!draft) {
    const open = () => {
      state.drafts.set(person.id, draftFor(person, state.hasPrinters));
      state.changed();
    };
    return html`<button type="button" class="secondary" ?disabled=${state.busy} @click=${open}>
      Change access for ${person.name}</button>`;
  }
  return editGrant({
    ...state,
    person,
    own,
    draft,
    close: () => {
      state.drafts.delete(person.id);
      state.changed();
    },
  });
}

/** Undefined is an incomplete choice; null deliberately includes future printers. */
function reviewedPrinters(scope: Scope, printers: readonly Printer[] | undefined): Person["printer_ids"] | undefined {
  if (scope === "choose") return;
  if (scope === "all") return null;
  if (scope === "none") return [];
  if (!scope.length || !printers || invalidSelection(scope, printers)) return;
  return scope;
}

function proposal(
  { draft, person, own, hasPrinters }: Editor,
  printers: readonly Printer[] | undefined,
): AccessChange | undefined {
  const { selection, scope, version } = draft;
  if (selection === "suspended" && person.suspended) return;
  const printerIds = hasPrinters && selection === "user" ? reviewedPrinters(scope, printers) : [];
  if (printerIds === undefined) return;
  return {
    kind: "access",
    id: person.id,
    name: person.name,
    own,
    version,
    role: selection === "suspended" ? person.workshop_role : selection,
    suspended: selection === "suspended",
    printerIds,
  };
}

function editGrant(form: Editor) {
  const { person, busy, draft, changed, close, printers } = form;
  const choices = printers?.status === "ready" && !printers.refreshing ? printers.data : undefined;
  const change = proposal(form, choices);
  const review = (event: Event) => {
    if (change && !busy) form.review(event, accessReview(person, change, form, choices));
  };
  return html`
    <fieldset ?disabled=${busy} class="settings-page-people-editor">
      <legend>Access for ${person.name}</legend>
      <label class="field">${form.standaloneFilament ? "Filament role" : "Workshop role"}
        <select .value=${draft.selection} @change=${(event: Event) => chooseRole(event, draft, changed)}>
          <option value="user" ?selected=${draft.selection === "user"}>User</option>
          <option value="admin" ?selected=${draft.selection === "admin"}>Admin</option>
          <option value="suspended" ?selected=${draft.selection === "suspended"}>Suspended</option>
        </select>
      </label>
      ${scope(form, choices)}
      <div class="settings-page-people-row-actions">
        <button type="button" data-action="secondary" @click=${close}>Cancel</button>
        <button type="button" data-action="primary" ?disabled=${!change} @click=${review}>Review access</button>
      </div>
    </fieldset>`;
}

function chooseRole(event: Event, draft: Draft, changed: () => void) {
  const value = event.currentTarget instanceof HTMLSelectElement ? event.currentTarget.value : "";
  if (value !== "admin" && value !== "user" && value !== "suspended") return;
  draft.selection = value;
  draft.scope = "choose";
  changed();
}

function scope(form: Editor, choices: readonly Printer[] | undefined) {
  switch (form.draft.selection) {
    case "suspended":
      return html`<p>${form.person.suspended ? "Choose a new role to restore access. Previous assignments won’t be restored." : "Cannot sign in until access is restored."}</p>`;
    case "admin":
      return html`<p>${
        form.hasPrinters ? "Can manage people, equipment and all local printers." : "Can manage people and settings."
      }</p>`;
    case "user":
      return form.hasPrinters ? printerScope(form, choices) : nothing;
    default:
      return form.draft.selection satisfies never;
  }
}

function printerScope(form: Editor, choices: readonly Printer[] | undefined) {
  const { draft, changed, person } = form;
  const { scope } = draft;
  const option = (label: string, value: "all" | "selected" | "none") => html`
    <label class="settings-page-people-option">
      <input type="radio" class="settings-page-people-radio" name="printers-${person.id}" value=${value}
        .checked=${value === "selected" ? typeof scope !== "string" : value === scope}
        @change=${() => {
          draft.scope = value === "selected" ? [] : value;
          changed();
        }}>${label}
    </label>`;
  return html`
    <fieldset class="settings-page-people-editor">
      <legend>Printer access</legend>
      <p>Choose which local printers ${person.name} can operate. Shared printers can still be monitored.</p>
      ${option(allPrinters, "all")}
      ${option("Only these printers", "selected")}
      ${typeof scope === "string" ? nothing : printerChoices(scope, form, choices)}
      ${option("No printers", "none")}
    </fieldset>`;
}

function invalidSelection(ids: readonly string[], printers: readonly Printer[]) {
  const available = new Set(printers.map(({ id }) => id));
  return ids.some((id) => !available.delete(id));
}

function printerChoices(
  ids: readonly string[],
  { draft, printers, changed }: Editor,
  choices: readonly Printer[] | undefined,
) {
  if (printers?.status === "failed")
    return html`<p class="banner" role="alert" data-code="printers_unread">Could not load printers. Reopen to try again.</p>`;
  if (!choices) return html`<p role="status">Loading printers…</p>`;
  if (invalidSelection(ids, choices))
    return html`<p class="banner" role="alert" data-code="printers_missing">Assigned printers don’t match the current list.</p>
      <button type="button" data-action="secondary" @click=${() => {
        draft.scope = [];
        changed();
      }}>Choose printers again</button>`;
  return html`
      <p>${ids.length ? "Printers added later are not included." : "Select at least one printer or choose No printers."}</p>
      ${choices.map(
        ({ id, name }) => html`<div class="settings-page-people-printer">
          <label class="checkbox">
            <input type="checkbox" .checked=${ids.includes(id)} @change=${() => {
              draft.scope = ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id];
              changed();
            }}>
            ${name}
          </label>
        </div>`,
      )}`;
}
