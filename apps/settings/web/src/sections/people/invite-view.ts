import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveControllerHost } from "lit";
import { SettingsReadError } from "../sign-in/session";
import type { Change, Notice } from "./changes";
import { currentRoster } from "./reviews";
import { type NewInvite, type Roster, until } from "./roster";

type Field = "link" | "code";
interface Copy {
  readonly field: Field;
  readonly state: "copying" | "copied" | "failed";
}

// The invitation works for a week; don't leave its secret on an unattended screen that long.
const DISPLAY_MINUTES = 5;
// Browser timers wrap above a signed 32-bit delay (e.g. if a response lacks Date and the clock is wrong).
const MAX_TIMEOUT_MS = 2_147_483_647;

function stillPending(invite: NewInvite, list: Roster | undefined, now: number) {
  if (invite.deadline <= now) return false;
  // A refresh or a transient read failure doesn't mean the invitation is gone.
  return !list || list.invites.some((row) => row.id === invite.id && row.deadline > now);
}

function lostAccess(value: ReadValue<Roster> | undefined) {
  return (
    value?.status === "failed" && value.error instanceof SettingsReadError && [401, 403].includes(value.error.status)
  );
}

export class Invitations {
  private issuing: { focus: Element | null } | undefined;
  private shown: NewInvite | undefined;
  private feedback: Copy | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: HTMLElement & ReactiveControllerHost) {
    host.addController(this);
  }

  hostConnected() {
    this.host.ownerDocument.addEventListener("visibilitychange", this.leave);
    this.host.ownerDocument.defaultView?.addEventListener("pagehide", this.leave);
  }

  hostDisconnected() {
    this.host.ownerDocument.removeEventListener("visibilitychange", this.leave);
    this.host.ownerDocument.defaultView?.removeEventListener("pagehide", this.leave);
    this.leave();
  }

  private leave = () => {
    this.reset();
    this.host.requestUpdate();
  };

  reset() {
    clearTimeout(this.timer);
    const selection = this.host.ownerDocument.getSelection();
    if (selection?.anchorNode && this.host.querySelector('[data-code="invite"]')?.contains(selection.anchorNode))
      selection.removeAllRanges();
    this.shown = undefined;
    this.issuing = undefined;
    this.feedback = undefined;
  }

  begin(change: Change) {
    if (change.kind === "invite") {
      this.reset();
      this.issuing = { focus: this.host.ownerDocument.activeElement };
    } else if (change.kind === "remove" && change.target === "invite" && change.id === this.shown?.id) {
      this.reset();
    }
  }

  issued(invite: NewInvite) {
    // Leaving while POST was in flight retires the reveal, not the roster refresh.
    if (!this.issuing) return;
    this.shown = { ...invite, deadline: Math.min(invite.deadline, Date.now() + DISPLAY_MINUTES * 60_000) };
  }

  update(visible: boolean, value: ReadValue<Roster> | undefined) {
    if (!visible || this.host.ownerDocument.hidden || lostAccess(value)) return this.reset();

    const now = Date.now();
    if (this.shown && !stillPending(this.shown, currentRoster(value), now)) this.reset();
    this.schedule(now, value?.status === "ready" || value?.status === "failed" ? value.data : undefined);
  }

  private schedule(now: number, list: Roster | undefined) {
    clearTimeout(this.timer);
    let next = this.shown?.deadline ?? Infinity;
    for (const row of list?.invites ?? []) {
      if (row.deadline > now) next = Math.min(next, row.deadline);
    }
    if (Number.isFinite(next))
      this.timer = setTimeout(() => this.host.requestUpdate(), Math.min(next - now, MAX_TIMEOUT_MS));
  }

  reveal(refreshing: boolean) {
    if (!this.issuing || !this.shown || refreshing) return;
    if (this.host.ownerDocument.activeElement === this.issuing.focus)
      this.host.querySelector('[data-invite="code"]')?.scrollIntoView({ block: "nearest" });
    this.issuing = undefined;
  }

  private done = () => {
    this.leave();
    this.host.querySelector<HTMLElement>(".settings-page-people-invite")?.focus();
  };

  private copy = async (field: Field) => {
    if (!this.shown?.[field] || this.shown.deadline <= Date.now()) return;
    const attempt: Copy = { field, state: "copying" };
    this.feedback = attempt;
    this.host.requestUpdate();
    try {
      await navigator.clipboard.writeText(this.shown[field]);
      if (this.feedback !== attempt) return;
      this.feedback = { field, state: "copied" };
    } catch {
      if (this.feedback !== attempt) return;
      this.feedback = { field, state: "failed" };
      const value = this.host.querySelector(`[data-invite="${field}"]`);
      if (value) this.host.ownerDocument.getSelection()?.selectAllChildren(value);
    }
    this.host.requestUpdate();
  };

  view(create: () => void, busy: boolean) {
    return html`<div class="actions settings-page-people-actions">
      <button type="button" class="settings-page-people-invite" aria-disabled=${busy ? "true" : "false"}
        @click=${create}>Create invite code</button>
    </div>${this.shown ? issuedInvite(this.shown, this.feedback, this.copy, this.done) : nothing}`;
  }
}

function copyConfirmation(feedback: Copy | undefined) {
  if (feedback?.state !== "copied") return nothing;
  return html`<p role="note" data-copied=${feedback.field}>${feedback.field === "link" ? "Link copied." : "Code copied."}</p>`;
}

function issuedInvite(invite: NewInvite, feedback: Copy | undefined, copy: (field: Field) => void, done: () => void) {
  const { link, code, expires_at } = invite;
  return html`
    <div class="settings-page-invitation" role="status" aria-atomic="false" data-code="invite">
      <h3 class="settings-page-card-title">Workshop invitation</h3>
      ${copyConfirmation(feedback)}
      <p role="note" data-consequence="private-once">
        ${link ? "Share the link or code privately." : "No link is available. Share the code privately."}
        Shown only now, for up to ${DISPLAY_MINUTES} minutes or until you leave.
      </p>
      <dl class="settings-page-invite-values">
        ${
          link
            ? html`<div class="settings-page-people-access"><dt>Link</dt>
          <dd class="settings-page-invite-detail settings-page-invite-value" aria-label="Invitation link" data-invite="link">${link}</dd></div>`
            : nothing
        }
        <div class="settings-page-people-access"><dt>Code</dt>
          <dd class="settings-page-invite-detail"><code class="settings-page-invite-value" data-invite="code">${code}</code></dd></div>
      </dl>
      <p class="settings-page-invite-detail" role="note" data-consequence="one-user">Anyone with ${link ? "the link or code" : "the code"} can join as a User.
        Works once for one person. Expires <time datetime=${expires_at}>${until(expires_at)}</time>.
        ${link ? "Opening the link doesn’t use it up." : ""}</p>
    </div>
    ${
      feedback?.state === "failed"
        ? html`<p role="alert" class="settings-page-copy-error">
      Couldn’t copy. <span role="note" data-recovery="select-${feedback.field}">Select the ${feedback.field} and copy it yourself.</span>
    </p>`
        : nothing
    }
    <div class="settings-page-people-row-actions">
      ${link ? html`<button type="button" data-action="primary" @click=${() => copy("link")}>Copy link</button>` : nothing}
      <button type="button" data-action=${link ? "secondary" : "primary"} @click=${() => copy("code")}>Copy code</button>
      <button type="button" data-action="secondary" @click=${done}>Done</button>
    </div>`;
}

export function invitationWarning({ code, message }: Notice) {
  if (code === "invite_unconfirmed")
    return html`<span role="note" data-consequence="may-be-pending">${message}</span>
      <span role="note" data-recovery="check-before-replacing">Check People. If you see the new invitation, withdraw it before creating another.</span>`;
  if (code === "withdraw_unconfirmed")
    return html`<span role="note" data-consequence="may-still-work">${message}</span>
      <span role="note" data-recovery="check-before-withdrawing">Check People to see if it’s still pending before withdrawing again.</span>`;
  return message;
}

export function inviteRow(invite: Roster["invites"][number], busy: boolean, withdraw: () => void) {
  const expired = invite.deadline <= Date.now();
  return html`<article class="provider settings-page-people-row settings-page-people-divider" aria-label="Invite code"
    data-state=${expired ? "expired" : "pending"}>
    <div>
      <p class="provider-name">Invite code <span class="settings-page-people-role">${expired ? "Expired" : "Pending"}</span></p>
      <p>Created <time datetime=${invite.created_at}>${until(invite.created_at)}</time> · ${expired ? "Expired" : "Expires"}
        <time datetime=${invite.expires_at}>${until(invite.expires_at)}</time></p>
      ${
        expired
          ? nothing
          : html`<p role="note" data-recovery="withdraw-before-replacing">
        The link and code can’t be shown again. If lost, withdraw this invitation before making another.
        Withdrawing stops anyone still joining, but doesn’t remove a User who already joined.</p>`
      }
    </div>
    ${
      expired
        ? nothing
        : html`<div class="settings-page-people-row-actions">
      <button type="button" data-action="secondary" ?disabled=${busy} @click=${withdraw}>Withdraw</button>
    </div>`
    }
  </article>`;
}
