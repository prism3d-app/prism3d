import type { ReadValue, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveControllerHost } from "lit";
import type { Change, Notice, RemovalProblem } from "./changes";
import { askRemoval, Confirmation, type Removal } from "./confirmation";
import type { Person, Roster } from "./roster";

type Recovery = RemovalProblem | { readonly kind: "checking"; readonly name: string };

export class Removals {
  private readonly confirmation: Confirmation;
  private state: { readonly kind: "review"; readonly removal: Removal; notice?: Notice } | Recovery | undefined;

  constructor(
    private readonly host: HTMLElement & ReactiveControllerHost,
    private readonly roster: ResourceController<Roster>,
  ) {
    this.confirmation = new Confirmation(host);
  }

  get review() {
    return this.state?.kind === "review" ? this.state : undefined;
  }

  get recovering() {
    return this.state && this.state.kind !== "review" ? this.state : undefined;
  }

  ask(event: Event, removal: Removal) {
    this.confirmation.ask(event);
    this.state = { kind: "review", removal };
    this.host.requestUpdate();
  }

  dismiss(problem?: RemovalProblem) {
    this.confirmation.dismiss();
    this.state = problem;
  }

  update() {
    const value = this.roster.value;
    if (this.review?.removal.subject.target === "profile" && value?.status === "failed") this.dismiss();
    // A retained ready value is not evidence that the requested check finished.
    if (this.state?.kind === "checking" && currentRoster(value)) this.state = undefined;
  }

  dialog(list: Roster, sending: boolean, visible: boolean, submit: (change: Change) => void) {
    const state = this.review;
    if (!state) return nothing;
    return askRemoval(
      this.confirmation,
      state.removal,
      { busy: sending, notice: sending ? undefined : state.notice, visible },
      () => {
        this.dismiss();
        this.host.requestUpdate();
      },
      () => {
        if (this.state === state) submit({ kind: "remove", ...state.removal.subject, list });
      },
    );
  }

  recovery(hasPrinters: boolean, review: (person: Person) => void) {
    const state = this.recovering;
    if (!state) return nothing;
    const back = () => {
      this.state = undefined;
      this.host.requestUpdate();
    };
    return recoveryCard(state, this.roster.value, hasPrinters, {
      check: () => {
        if (state.kind === "removal" && state.code === "removal_unconfirmed")
          this.state = { kind: "checking", name: state.name };
        this.roster.retry();
      },
      back,
      review: (person) => {
        review(person);
        back();
      },
    });
  }
}

export function currentRoster(value: ReadValue<Roster> | undefined) {
  return value?.status === "ready" && !value.refreshing ? value.data : undefined;
}

interface Actions {
  readonly check: () => void;
  readonly back: () => void;
  readonly review: (person: Person) => void;
}

function recoveryCard(state: Recovery, value: ReadValue<Roster> | undefined, hasPrinters: boolean, actions: Actions) {
  const list = currentRoster(value);
  const code = state.kind === "checking" ? "removal_unconfirmed" : state.code;
  const current = state.kind === "removal" ? list?.people.find(({ id }) => id === state.id) : undefined;
  const failed = value?.status === "failed";
  return html`<section class="settings-page-card people" id="people" tabindex="-1" aria-label="People">
    <header role="alert" data-code=${code}>${explanation(code, state.name)}</header>
    ${code === "stale_access" && current ? accessSummary(current, hasPrinters) : nothing}
    ${failed ? html`<p class="banner" role="alert" data-code="unread">People could not be read. Check again.</p>` : nothing}
    ${!failed && !list ? html`<p role="status">Checking People…</p>` : recoveryActions(code, current, failed, actions)}
  </section>`;
}

function explanation(code: RemovalProblem["code"], name: string) {
  switch (code) {
    case "stale_access":
      return html`<h2 class="settings-page-card-title">${name}’s access changed</h2>
        <p>This profile changed after you reviewed it. The workshop didn’t remove ${name}.</p>`;
    case "last_admin":
      return html`<h2 class="settings-page-card-title">${name} can’t be removed yet</h2>
        <p>${name} is the only Admin who can sign in. A workshop always keeps at least one. A suspended Admin doesn’t count.</p>
        <p>Make someone else an Admin first. If two Admins step down or are removed at the same time, only the first change is saved.</p>`;
    case "removal_denied":
      return html`<h2 class="settings-page-card-title">Removal denied</h2>
        <p>You don’t have permission to remove ${name}. The profile was not removed.</p>`;
    case "removal_unconfirmed":
      return html`<h2 class="settings-page-card-title">We don’t know if this was saved</h2>
        <p><span role="note" data-consequence="removal-may-have-completed">The workshop didn’t answer. ${name} may already have been removed.</span>
          <span role="note" data-consequence="no-automatic-retry">We won’t try again automatically.</span></p>
        <p role="note" data-recovery="check-people">Check People to see whether ${name} is still listed before doing anything else.</p>`;
    default:
      return code satisfies never;
  }
}

function recoveryActions(code: RemovalProblem["code"], person: Person | undefined, failed: boolean, actions: Actions) {
  if (failed || code === "removal_unconfirmed") {
    return html`<button type="button" data-action="primary" @click=${actions.check}>Check People</button>`;
  }
  const stale = code === "stale_access";
  return html`<div class="settings-page-people-row-actions">
    ${
      stale && person
        ? html`<button type="button" data-action="primary" @click=${() => actions.review(person)}>Review current access</button>`
        : nothing
    }
    <button type="button" data-action="secondary" @click=${actions.back}>${stale ? "Back to People" : "Back"}</button>
  </div>`;
}

function accessSummary(person: Person, hasPrinters: boolean) {
  const role = person.suspended ? "Suspended" : person.workshop_role === "admin" ? "Admin" : "User";
  const detail = (label: string, value: string) => html`<div class="settings-page-people-access">
    ${label}<span class="settings-page-people-access-value">${value}</span>
  </div>`;
  return html`${detail("Role now", role)}${hasPrinters ? detail("Printers now", printers(person)) : nothing}`;
}

function printers(person: Person) {
  if (person.suspended) return "None while suspended";
  if (person.workshop_role === "admin") return "All printers · Admins are not restricted";
  if (person.printer_ids === null) return "All local printers, including future printers";
  return person.printer_ids.length ? `Selected printers · ${person.printer_ids.length}` : "None";
}
