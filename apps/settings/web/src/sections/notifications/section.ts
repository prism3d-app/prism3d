import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { clearKeys } from "../destination-controls";
import { type Saved, type Status, settingsResource, statusResource } from "../home-assistant/connection-api";
import { RequestFailure } from "../home-assistant/requests";
import { LocalSettingsSection, type SectionSession, SettingsReadError } from "../sign-in/session";
import { type Edit, type Overview, overview, save } from "./api";
import { addition } from "./draft";
import { feedback, type Notice, showError } from "./feedback";
import { type Screen, screen } from "./view";
import "./notifications.css";

let next = 0;

function denied(error: Error) {
  if (error instanceof RequestFailure) return error.ingressDenied || error.status === 403;
  return error instanceof SettingsReadError && error.status === 403;
}

/** Edits always refer to the selection the Admin reviewed, not the latest reload. */
function superseded(page: Screen, data: Overview) {
  if (page.kind === "home_assistant") return page.source !== data.source_revision;
  if (page.kind === "missing") return data.source_revision !== null;
  if (!("item" in page)) return false;
  const item = data.destinations.find(({ id }) => id === page.item.id);
  return item?.revision !== page.item.revision || item.needs_relink !== page.item.needs_relink;
}

export class SettingsNotifications extends LocalSettingsSection {
  private readonly fieldPrefix = `notifications-${++next}`;
  private readonly reader = new ResourceController<Overview>(this);
  private readonly managed = new ResourceController<Status>(this);
  private readonly manual = new ResourceController<Saved | null>(this);
  private binding: SectionSession | undefined;
  private pending: AbortController | undefined;
  private page: Screen = { kind: "list" };
  private history: { page: Screen; key: string }[] = [];
  private notice: Notice = "idle";
  private focusKey: string | undefined;

  private lease() {
    return this.settings?.notifications ? this.sectionSession(true, "including-ingress") : undefined;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.reset();
  }

  private reset() {
    clearKeys(this);
    this.pending?.abort();
    this.pending = undefined;
    this.binding = undefined;
    this.reader.use(undefined, undefined);
    this.manual.use(undefined, undefined);
    this.managed.use(undefined, undefined);
    this.page = { kind: "list" };
    this.history = [];
    this.notice = "idle";
    this.focusKey = undefined;
  }

  protected override willUpdate(changes: ReadonlyMap<PropertyKey, unknown>) {
    const current = this.lease();
    if (current?.session !== this.binding?.session) {
      this.reset();
      if (!current || !this.settings?.visible) return;
      this.binding = current;
      this.reader.use(current.runtime, overview(current.session));
      if (this.settings.ingressPath) this.managed.use(current.runtime, statusResource);
      else if (this.settings.climate) this.manual.use(current.runtime, settingsResource);
    } else if (this.returned(changes)) this.refresh();
    this.review();
  }

  private returned(changes: ReadonlyMap<PropertyKey, unknown>) {
    const before = changes.get("settings");
    return this.settings?.visible && before && typeof before === "object" && "visible" in before && !before.visible;
  }

  private review() {
    const value = this.reader.value;
    for (const answer of [value, this.manual.value, this.managed.value]) {
      if (answer?.status === "failed" && denied(answer.error)) return this.deny();
    }
    if (value?.status === "failed" && this.notice !== "failed") {
      this.home("failed");
    } else if (value?.status === "ready" && this.notice === "failed") {
      this.home("idle");
    } else if (value?.status === "ready" && !this.pending && superseded(this.page, value.data)) {
      this.home("conflict");
    }
  }

  private deny() {
    const lease = this.binding;
    this.reset();
    this.binding = lease;
    this.home("denied");
  }

  private refresh() {
    this.reader.retry();
    this.manual.retry();
    this.managed.retry();
  }

  private get busy() {
    const value = this.reader.value;
    return !!this.pending || value?.status !== "ready" || !!value.refreshing;
  }

  private home(notice: Notice) {
    clearKeys(this);
    this.history = [];
    this.page = { kind: "list" };
    this.notice = notice;
    this.focusKey = notice === "idle" ? "heading" : "feedback";
  }

  private reload = () => {
    this.home("idle");
    this.refresh();
    this.requestUpdate();
  };

  private open = (page: Screen, key: string) => {
    if (this.busy) return;
    this.history.push({ page: this.page, key });
    this.page = page;
    this.notice = "idle";
    this.focusKey = "heading";
    this.requestUpdate();
  };

  private back = () => {
    if (this.busy) return;
    const previous = this.history.pop();
    if (!previous) return;
    clearKeys(this);
    this.page = previous.page;
    this.focusKey = previous.key;
    this.notice = "idle";
    this.requestUpdate();
  };

  private submit = (event: Event) => {
    event.preventDefault();
    if (!(event.currentTarget instanceof HTMLFormElement) || this.busy) return;
    if (this.page.kind !== "ntfy" && this.page.kind !== "home_assistant") return;
    const result = addition(this.page, new FormData(event.currentTarget));
    if (typeof result !== "string") return void this.write(result);
    this.notice = result;
    this.focusKey = "feedback";
    this.requestUpdate();
  };

  private input = (event: Event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && ["server", "topic"].includes(target.name)) clearKeys(this);
    this.notice = "idle";
    this.requestUpdate();
  };

  private async write(edit: Edit) {
    const binding = this.binding;
    if (!binding || !this.settings?.visible || this.busy || binding.session !== this.lease()?.session) return;
    clearKeys(this);
    const pending = new AbortController();
    this.pending = pending;
    this.notice = "idle";
    this.requestUpdate();
    const result = await save(binding.runtime, edit, pending.signal);
    if (pending.signal.aborted || binding !== this.binding) return;
    this.pending = undefined;
    if (result === "denied") this.deny();
    else if (result === "invalid" || result === "key") {
      this.notice = result;
      this.focusKey = "feedback";
    } else this.home(result);
    this.requestUpdate();
  }

  protected override updated() {
    const key = this.focusKey;
    this.focusKey = undefined;
    const invalid = showError(this, this.fieldPrefix, this.notice);
    if (!key || !this.settings?.visible) return;
    const trigger = [...this.querySelectorAll<HTMLElement>("[data-key]")].find((node) => node.dataset["key"] === key);
    (invalid ?? trigger ?? this.querySelector<HTMLElement>("section"))?.focus();
  }

  private get unavailable() {
    const managed = this.managed.value;
    const manual = this.manual.value;
    if (managed?.status === "failed" || manual?.status === "failed") return true;
    const state =
      managed?.status === "ready" ? managed.data.state : manual?.status === "ready" && manual.data?.status.state;
    return state === "disconnected" || state === "not_connected";
  }

  protected override render() {
    if (!this.binding || !this.settings) return nothing;
    const value = this.reader.value;
    const progress = this.pending ? "Saving…" : value?.status === "ready" && value.refreshing ? "Refreshing…" : "";
    return html`<div id="notifications" tabindex="-1" @input=${this.input} @keydown=${(event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) this.back();
    }}>${feedback(this.fieldPrefix, this.notice, progress)}${this.content()}</div>`;
  }

  private content() {
    const value = this.reader.value;
    const settings = this.settings;
    if (!settings || !value) return nothing;
    if (value.status === "loading") return html`<p role="status" data-code="loading">Loading destinations…</p>`;
    const retry =
      value.status === "failed"
        ? html`<button type="button" data-action="primary" @click=${this.reload}>Try again</button>`
        : nothing;
    if ((value.status !== "ready" && value.status !== "failed") || !value.data) return retry;
    const apps = this.binding?.runtime.installed;
    const printers = apps?.find(({ id }) => id === "printers");
    return html`${retry}<div class="settings-page-columns">${screen(
      {
        data: value.data,
        prefix: this.fieldPrefix,
        busy: this.busy,
        ingress: settings.ingressPath,
        climate: settings.climate,
        unavailable: this.unavailable,
        printers:
          !!printers?.help?.settingsHelp?.["printer-alerts"] &&
          settings.installed.some(
            ({ id, settingsSections }) => id === "printers" && settingsSections.includes("printers-settings"),
          ),
        automations: settings.installed.some(({ id }) => id === "automations"),
        open: this.open,
        back: this.back,
        reload: this.reload,
        submit: this.submit,
        save: (edit) => void this.write(edit),
      },
      this.page,
    )}</div>`;
  }
}

customElements.define("settings-notifications", SettingsNotifications);
