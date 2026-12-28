import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveController, type TemplateResult } from "lit";
import { settingsHref } from "../../../../../../shared/web/src/settings";
import {
  changed,
  type JobAlerts,
  jobAlerts,
  type Recipient,
  recipients,
  saveJobAlerts,
  unavailable,
} from "../../settings/job-alerts";
import { SettingUnavailable } from "../../settings/preferences";
import { banner, type SettingsElement } from "../../settings/view";
import { alertPanel, companion, heading, type Panel } from "./alert-cards";

type State = "idle" | "saving" | "saved" | "conflict" | "unconfirmed" | "invalid" | "denied";

const errors = {
  conflict: "The alert settings or destinations changed. Reload and review before editing again.",
  unconfirmed: "Could not confirm the save. Reload to check the current settings before editing again.",
  invalid: "Check the event messages and selected destinations before saving again.",
};

/** One workshop edit across the Printer alerts and Destinations cards. */
export class AlertEditor implements ReactiveController {
  private readonly policy: ResourceController<JobAlerts | null>;
  private readonly list: ResourceController<readonly Recipient[]>;
  private session: Session | undefined;
  private visible = false;
  private state: State = "idle";
  private draft: JobAlerts | undefined;
  private panel: Panel = "overview";
  private focus = "";

  constructor(
    private readonly host: SettingsElement,
    private readonly id: string,
    private readonly signIn: () => void,
  ) {
    this.policy = new ResourceController(host);
    this.list = new ResourceController(host);
    host.addController(this);
  }

  private get runtime() {
    return runtimeFor(this.host.ownerDocument);
  }

  get available() {
    const value = this.policy.value;
    return (
      !!this.session &&
      this.state !== "denied" &&
      value?.status !== "signed-out" &&
      value?.status !== "not-installed" &&
      !(value?.status === "ready" && value.data === null)
    );
  }

  hostDisconnected() {
    this.session = undefined;
    this.reset();
  }

  // Runtime changes can reach the observers before Settings replaces the old visit.
  private currentAdmin() {
    const section = this.host.settings?.session;
    if (section?.access.role !== "admin") return;
    const current = this.runtime.session;
    if (current?.access.role !== "admin" || current.epoch !== section.epoch) return;
    if (current.access.version === section.access.version && current.access.profile === section.access.profile)
      return current;
    return undefined;
  }

  hostUpdate() {
    const settings = this.host.settings;
    const session = this.currentAdmin();
    if (this.session !== session) {
      this.session = session;
      this.reset();
      this.policy.use(session ? this.runtime : undefined, jobAlerts);
      this.list.use(undefined, undefined);
    } else if (settings?.visible && !this.visible) {
      this.refresh();
    }
    this.visible = !!settings?.visible;
    if (!session || !this.available) return;
    this.observeRecipients();
  }

  private observeRecipients() {
    const policy = this.policy.value;
    if (policy?.status === "ready" && !this.list.value) this.list.use(this.runtime, recipients);
    for (const value of [policy, this.list.value]) {
      if (value?.status === "failed" && value.error instanceof SettingUnavailable) this.deny(value.error);
    }
  }

  hostUpdated() {
    if (!this.focus || !this.visible) return;
    const target = this.host.querySelector<HTMLElement>(`[data-alert-focus="${this.focus}"]`);
    (target ?? this.host.querySelector<HTMLElement>("#printer-alerts"))?.focus();
    this.focus = "";
  }

  private deny(error: SettingUnavailable) {
    this.reset();
    this.state = "denied";
    if (error.status === 401) this.signIn();
  }

  private reset() {
    this.draft = undefined;
    this.state = "idle";
    this.panel = "overview";
    this.focus = "";
  }

  refresh() {
    if (!this.session || !this.available || this.state === "saving") return;
    this.policy.retry();
    this.list.retry();
  }

  private reload = () => {
    this.reset();
    this.refresh();
    this.host.requestUpdate();
  };

  private edit = (draft: JobAlerts) => {
    this.draft = draft;
    this.state = "idle";
    this.host.requestUpdate();
  };

  private open = (panel: Panel, focus = "card") => {
    // An in-progress template must never be applied to another Admin's replacement.
    if (typeof panel !== "string" && this.policy.value?.status === "ready") {
      this.draft ??= this.policy.value.data ?? undefined;
    }
    this.panel = panel;
    this.focus = focus;
    this.host.requestUpdate();
  };

  private async save(draft: JobAlerts) {
    if (this.state === "saving") return;
    this.state = "saving";
    this.host.requestUpdate();
    try {
      const result = await this.runtime.mutate(saveJobAlerts, draft);
      if (this.draft !== draft) return;
      this.state = result.status;
      if (result.status === "saved") this.draft = undefined;
    } catch (error) {
      if (this.draft !== draft) return;
      if (error instanceof SettingUnavailable) this.deny(error);
      else this.state = "unconfirmed";
    }
    this.host.requestUpdate();
  }

  private feedback() {
    if (this.state === "saved") return html`<p role="status" data-state="saved">Printer alerts saved.</p>`;
    if (this.state === "saving") return html`<p role="status">Saving alerts…</p>`;
    if (this.state === "invalid") return banner(errors.invalid, this.state);
    return nothing;
  }

  private actions(draft: JobAlerts, busy: boolean, dirty: boolean) {
    if (this.panel !== "overview") return nothing;
    return html`${this.feedback()}
      <div class="printers-settings-alert-actions">
        <button type="button" data-action="primary" ?disabled=${busy || !dirty || this.state === "invalid"}
          @click=${() => this.save(draft)}>Save alerts</button>
        <button type="button" data-action="secondary" ?disabled=${this.state === "saving"}
          @click=${this.reload}>${dirty ? "Discard and reload" : "Reload"}</button>
      </div>
      ${!draft.destinations.length ? html`<p class="quiet">No alerts will be sent without a destination.</p>` : nothing}`;
  }

  render() {
    if (!this.available) return nothing;
    const policy = this.policy.value;
    const list = this.list.value;
    if (policy?.status === "failed" || list?.status === "failed") {
      return this.recovery("Could not read alerts or destinations. Try again before editing.", "read_failed");
    }
    if (policy?.status !== "ready" || !policy.data || list?.status !== "ready") {
      return this.card(html`${heading("Printer alerts", this.id)}<p role="status">Loading printer alerts…</p>`);
    }
    return this.cards(policy.data, list.data, Boolean(policy.refreshing || list.refreshing));
  }

  private cards(saved: JobAlerts, list: readonly Recipient[], refreshing: boolean) {
    const state = this.state;
    if (state === "conflict" || state === "unconfirmed") return this.recovery(errors[state], state);
    const draft = this.draft ?? saved;
    if (draft.revision !== saved.revision && state !== "saving") return this.recovery(errors.conflict, "conflict");
    const busy = refreshing || state === "saving";
    const blocked = busy || unavailable(draft, list).length > 0;
    const editor = { draft, busy, id: this.id, panel: this.panel, edit: this.edit, open: this.open };
    const main = this.card(html`${alertPanel(editor)}${this.actions(draft, blocked, changed(saved, draft))}`);
    return html`${main}${companion(editor, list, this.manageLink())}`;
  }

  private manageLink() {
    const manage = this.runtime.installed.find(({ id }) => id === "settings")?.help?.settingsHelp?.["notifications"];
    return manage ? settingsHref(this.host.settings?.ingressPath ?? "", "/settings#notifications") : undefined;
  }

  private recovery(message: string, code: string) {
    return this.card(html`${heading("Printer alerts", this.id)}${banner(message, code)}
      <button type="button" data-action="secondary" @click=${this.reload}>Reload alerts</button>`);
  }

  private card(content: TemplateResult) {
    return html`<section id="printer-alerts" tabindex="-1" class="settings-page-card" aria-labelledby=${this.id}>
      ${content}
    </section>`;
  }
}
