import type { ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import { day, type NewInvite, type Roster } from "./roster";

export function invites(create: () => void, invite: NewInvite | undefined, busy: boolean) {
  return html`<div class="actions settings-page-people-actions">
    <button type="button" class="settings-page-people-invite" aria-disabled=${busy ? "true" : "false"}
      @click=${create}>Create invite code</button>
  </div>${invite ? issuedInvite(invite) : nothing}`;
}

function issuedInvite(invite: NewInvite) {
  return html`<div class="settings-page-people-code" role="status" data-code="invite">
    <p>Give this code to the person you are inviting. It works once, until ${day(invite.expires_at)}, and is not shown again.</p>
    <code class="settings-page-people-code-value">${invite.code}</code>
  </div>`;
}

export function revealInvite(
  host: HTMLElement & { settings: SectionContext | undefined },
  focus: Element | null,
  invite: NewInvite | undefined,
  busy: boolean,
  value: ReadValue<Roster> | undefined,
  list: Roster | undefined,
) {
  if (!invite || !focus || busy) return focus;
  if (value?.status !== "failed" && !list?.invites.some(({ id }) => id === invite.id)) return focus;
  if (host.settings?.visible && host.ownerDocument.activeElement === focus)
    host.querySelector('[data-code="invite"]')?.scrollIntoView({ block: "nearest" });
  return null;
}
