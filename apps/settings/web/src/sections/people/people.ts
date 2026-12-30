import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { LocalSettingsSection, type SectionSession, SettingsReadError, signIn } from "../sign-in/session";
import { type Change, changeRoster, type Notice, type Result, unknownChange } from "./changes";
import { passkeyRemoval, profileRemoval } from "./confirmation";
import { type Draft, draftFor, grantView, printerList } from "./grants";
import { invites, revealInvite } from "./invite-view";
import { currentRoster, Removals } from "./removal";
import { type NewInvite, ownProfile, type Person, type PersonalCode, type Roster, roster } from "./roster";
import { issuedCode, peopleCard, personRow, rosterRows } from "./rows";

export class SettingsPeople extends LocalSettingsSection {
  static override properties = { ...LocalSettingsSection.properties, personal: { type: Boolean } };
  declare personal: boolean | undefined;
  private readonly roster = new ResourceController<Roster>(this);
  private readonly printers = new ResourceController<Awaited<ReturnType<typeof printerList.read>>>(this);
  private readonly removals = new Removals(this, this.roster);
  private readonly grants = new Map<string, Draft>();
  private readonly renaming = new Map<string, string>();
  private lease: SectionSession | undefined;
  private readingPrinters = false;
  private notice: Notice | undefined;
  private sending = false;
  private code: PersonalCode | undefined;
  private invite: NewInvite | undefined;
  private inviteFocus: Element | null = null;
  private lastList: Roster | undefined;

  private get admin() {
    return this.lease?.session.access.role === "admin";
  }
  private get hasPrinters() {
    return this.settings?.installed.some(({ id }) => id === "printers") ?? false;
  }

  private get busy() {
    return this.sending || (!this.personal && !currentRoster(this.roster.value));
  }

  private get expired() {
    const value = this.roster.value;
    return value?.status === "failed" && value.error instanceof SettingsReadError && value.error.status === 401;
  }

  private get list() {
    const value = this.roster.value;
    return !this.expired && (value?.status === "ready" || value?.status === "failed") ? value.data : undefined;
  }

  protected override willUpdate() {
    const lease = this.sectionSession();
    if (lease?.session !== this.lease?.session) this.reset(lease);
    this.removals.update();
    this.refreshDrafts();
    const reading =
      this.admin && this.hasPrinters && [...this.grants.values()].some((draft) => draft.selection === "user");
    if (reading !== this.readingPrinters) {
      this.readingPrinters = reading;
      this.printers.use(lease?.runtime, reading ? printerList : undefined);
    }
  }

  private refreshDrafts() {
    const list = this.list;
    if (!list || list === this.lastList) return;
    if (this.invite && !list.invites.some(({ id }) => this.invite?.id === id)) this.invite = undefined;
    for (const [id, draft] of this.grants) {
      if (!list.people.some((person) => person.id === id && person.access_version === draft.version))
        this.grants.delete(id);
    }
    this.lastList = list;
  }

  protected override updated() {
    if (this.expired && this.settings && this.lease) {
      this.removals.dismiss();
      signIn(this.ownerDocument, this.settings);
    }
    this.inviteFocus = revealInvite(this, this.inviteFocus, this.invite, this.busy, this.roster.value, this.list);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.reset();
  }

  private reset(lease?: SectionSession) {
    this.removals.dismiss();
    this.lease = lease;
    this.roster.use(lease?.runtime, lease ? (this.personal ? ownProfile : roster) : undefined);
    this.readingPrinters = false;
    this.printers.use(undefined, undefined);
    this.grants.clear();
    this.renaming.clear();
    this.lastList = undefined;
    this.notice = undefined;
    this.sending = false;
    this.code = undefined;
    this.invite = undefined;
    this.inviteFocus = null;
  }

  private beginChange(change: Change) {
    const lease = this.lease;
    if (!lease || this.busy || this.removals.recovering || this.expired || !this.isCurrent(lease)) return;
    this.sending = true;
    this.notice = undefined;
    if (change.kind === "device" || change.kind === "recovery") this.code = undefined;
    this.requestUpdate();
    return lease;
  }

  private async change(change: Change) {
    const lease = this.beginChange(change);
    if (!lease) return;
    const result = await lease.runtime.mutate(changeRoster, change).catch(() => unknownChange(change));
    if (lease !== this.lease || !this.isCurrent(lease)) return;
    this.sending = false;
    if (result.kind === "removal") this.removals.dismiss(result);
    else this.showResult(change, result);
    this.requestUpdate();
    if (result.kind === "removal") {
      await this.updateComplete;
      if (lease === this.lease && this.settings?.visible) this.querySelector<HTMLElement>("#people")?.focus();
    }
  }

  private showResult(change: Change, result: Result) {
    if (result.kind === "sign-in" && this.settings) {
      this.removals.dismiss();
      signIn(this.ownerDocument, this.settings);
    } else if (result.kind === "invite") this.invite = result.data;
    else if (result.kind === "code") this.code = result.data;
    else if (result.kind === "notice") {
      const draft = change.kind === "access" ? this.grants.get(change.id) : undefined;
      if (draft && result.notice.code === "access_unconfirmed") draft.notice = result.notice;
      else if (this.removals.review) this.removals.review.notice = result.notice;
      else this.notice = result.notice;
    } else if (result.kind === "done") this.changed(change);
  }

  private changed(change: Change) {
    if (change.kind === "rename") this.renaming.delete(change.id);
    if (change.kind === "access") this.grants.delete(change.id);
    if (change.kind === "remove" && change.target === "invite" && this.invite?.id === change.id)
      this.invite = undefined;
    if (change.kind === "remove" && change.target !== "invite") this.removals.dismiss();
  }

  private person(person: Person, own: boolean, divider: boolean) {
    const personal = this.personal === true && own;
    const admin = this.admin && !this.personal;
    return personRow({
      person,
      own,
      divider,
      admin,
      busy: this.busy,
      grants: admin
        ? grantView(person, own, {
            drafts: this.grants,
            busy: this.busy,
            hasPrinters: this.hasPrinters,
            standaloneFilament: this.settings?.standaloneFilament ?? false,
            printers: this.printers.value,
            changed: () => this.requestUpdate(),
            save: (change) => void this.change(change),
          })
        : nothing,
      personal: personal
        ? { settings: this.settings, runtime: this.lease?.runtime, remembered: this.lease?.session.remembered === true }
        : undefined,
      remove: (event) => this.removals.ask(event, profileRemoval(person)),
      device: () => void this.change({ kind: "device" }),
      recovery: () => void this.change({ kind: "recovery", id: person.id }),
      passkeys: {
        editing: this.renaming,
        edit: (id, draft) => {
          if (draft === undefined) this.renaming.delete(id);
          else this.renaming.set(id, draft);
          this.requestUpdate();
        },
        rename: (id, label) => void this.change({ kind: "rename", id, label }),
        remove: (event, passkey) => this.removals.ask(event, passkeyRemoval(person, passkey)),
      },
    });
  }

  private createInvite = () => {
    if (this.busy) return;
    this.inviteFocus = this.ownerDocument.activeElement;
    void this.change({ kind: "invite" });
  };

  private dismissCode = () => {
    this.code = undefined;
    this.requestUpdate();
  };

  private contents(list: Roster) {
    const { busy, invite, code } = this;
    const own = list.people.find(({ id }) => id === list.you);
    return html`
      ${
        this.personal
          ? own && this.person(own, true, false)
          : rosterRows(
              list,
              (p, i) => this.person(p, p.id === list.you, i > 0),
              busy,
              (id) => void this.change({ kind: "remove", id, target: "invite", list }),
            )
      }
      ${code ? issuedCode(code, this.dismissCode) : nothing}
      ${this.admin && !this.personal ? invites(this.createInvite, invite, busy) : nothing}
      ${this.removals.dialog(list, busy, this.settings?.visible ?? false, (change) => void this.change(change))}`;
  }

  protected override render() {
    if (!this.lease || this.expired || (!this.admin && !this.personal)) return nothing;
    if (this.removals.recovering)
      return this.removals.recovery(this.hasPrinters, (person) => {
        this.grants.set(person.id, draftFor(person, this.hasPrinters));
      });
    const list = this.list;
    return peopleCard(
      this.personal === true,
      list,
      this.roster.value?.status === "failed",
      this.removals.review ? undefined : this.notice,
      list ? this.contents(list) : nothing,
    );
  }
}

customElements.define("settings-people", SettingsPeople);
