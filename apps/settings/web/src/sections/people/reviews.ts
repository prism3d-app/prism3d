import type { ReadValue, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveControllerHost } from "lit";
import { accessSummary } from "./access-review";
import type { Change, Notice, ProfileProblem } from "./changes";
import { Confirmation, type Review } from "./confirmation";
import type { Person, Roster } from "./roster";

type Recovery = ProfileProblem | { readonly kind: "checking"; readonly problem: ProfileProblem };

export class Reviews {
  private readonly confirmation: Confirmation;
  private state: { readonly kind: "review"; readonly question: Review; notice?: Notice } | Recovery | undefined;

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

  ask(event: Event, question: Review) {
    if (this.state) return;
    this.confirmation.ask(event);
    this.state = { kind: "review", question };
    this.host.requestUpdate();
  }

  dismiss(problem?: ProfileProblem) {
    this.confirmation.dismiss();
    this.state = problem;
  }

  update() {
    const value = this.roster.value;
    const subject = this.review?.question.subject;
    if (subject && !("target" in subject && subject.target === "passkey") && value?.status === "failed") this.dismiss();
    // A retained ready value is not evidence that the requested check finished.
    if (this.state?.kind === "checking" && currentRoster(value)) this.state = undefined;
  }

  dialog(list: Roster, sending: boolean, visible: boolean, submit: (change: Change) => void) {
    const state = this.review;
    if (!state) return nothing;
    const { subject, title, detail } = state.question;
    const removing = "target" in subject;
    return this.confirmation.view(
      "people",
      {
        title,
        detail,
        kind: removing ? "danger" : "primary",
        action: removing ? "Remove" : "Save access",
        waiting: removing ? "Removing…" : "Saving…",
        busy: sending,
        notice: sending ? undefined : state.notice,
        cancel: () => {
          this.dismiss();
          this.host.requestUpdate();
        },
        confirm: () => {
          if (visible && this.state === state) submit(removing ? { kind: "remove", ...subject, list } : subject);
        },
      },
      visible,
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
        if (state.kind === "problem" && state.code === "unconfirmed") this.state = { kind: "checking", problem: state };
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

function alertCode({ code, operation }: ProfileProblem) {
  return code === "unconfirmed" || code === "denied" ? `${operation}_${code}` : code;
}

function recoveryCard(state: Recovery, value: ReadValue<Roster> | undefined, hasPrinters: boolean, actions: Actions) {
  const list = currentRoster(value);
  const problem = state.kind === "checking" ? state.problem : state;
  const { code } = problem;
  const current = list?.people.find(({ id }) => id === problem.id);
  const failed = value?.status === "failed";
  return html`<section class="settings-page-card people" id="people" tabindex="-1" aria-label="People">
    <header role="alert" data-code=${alertCode(problem)}>${explanation(problem)}</header>
    ${code === "stale_access" && current ? accessSummary(current, hasPrinters) : nothing}
    ${failed ? html`<p class="banner" role="alert" data-code="unread">People could not be read. Check again.</p>` : nothing}
    ${!failed && !list ? html`<p role="status">Checking People…</p>` : recoveryActions(code, current, failed, actions)}
  </section>`;
}

function explanation({ code, name, operation, own }: ProfileProblem) {
  const removing = operation === "removal";
  switch (code) {
    case "stale_access":
      return html`<h2 class="settings-page-card-title">${name}’s access changed</h2>
        <p>This profile changed after you reviewed it. ${removing ? `The workshop didn’t remove ${name}.` : "Your changes weren’t saved."}</p>`;
    case "last_admin":
      return html`<h2 class="settings-page-card-title">${removing ? `${name} can’t be removed yet` : "Keep an Admin who can sign in"}</h2>
        <p role="note" data-consequence="last-admin">${name} is the only Admin who can sign in. A suspended Admin doesn’t count.</p>
        <p role="note" data-recovery="another-admin">Make someone else an Admin first and check they can sign in. If two Admins step down at the same time, only the first change is saved.</p>`;
    case "denied":
      return removing
        ? html`<h2 class="settings-page-card-title">Removal denied</h2>
          <p>You don’t have permission to remove ${name}. The profile was not removed.</p>`
        : html`<h2 class="settings-page-card-title">Access change denied</h2>
          <p>You don’t have permission to change ${name}’s access. Nothing was saved.</p>`;
    case "unconfirmed":
      return html`<h2 class="settings-page-card-title">We don’t know if this was saved</h2>
        <p>${
          removing
            ? html`<span role="note" data-consequence="removal-may-have-completed">The workshop didn’t answer. ${name} may already have been removed.</span>`
            : html`<span role="note" data-consequence="access-may-have-changed">${name}’s access may already have changed.</span>`
        }
          ${own ? html`<span role="note" data-consequence="may-be-signed-out">You may already be signed out.</span>` : nothing}
          <span role="note" data-consequence="no-automatic-retry">We won’t try again automatically.</span></p>
        <p role="note" data-recovery="check-people">Check People to see ${removing ? `whether ${name} is still listed` : "the current access"} before doing anything else.</p>`;
    default:
      return code satisfies never;
  }
}

function recoveryActions(code: ProfileProblem["code"], person: Person | undefined, failed: boolean, actions: Actions) {
  if (failed || code === "unconfirmed") {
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
