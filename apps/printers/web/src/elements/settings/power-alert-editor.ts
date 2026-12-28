import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveController, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { type Recipient, recipients, validTemplate } from "../../settings/job-alerts";
import {
  DEFAULT_MESSAGE,
  type PowerEdit,
  type PrinterPower,
  powerAlerts,
  savePowerAlert,
  WATTS,
} from "../../settings/power-alerts";
import { SettingUnavailable } from "../../settings/preferences";
import { banner, type SettingsElement } from "../../settings/view";
import * as view from "./power-alert-view";

type Panel = "edit" | "message" | "preview" | "review";

export class PowerAlertEditor implements ReactiveController {
  private readonly policies: ResourceController<readonly PrinterPower[] | null>;
  private readonly destinations: ResourceController<readonly Recipient[]>;
  private choosingDestinations = false;
  private session: Session | undefined;
  private draft: view.Draft | undefined;
  private message = "";
  private panel: Panel = "edit";
  private focus = "";
  private busy = false;
  private denied = false;
  private result: "saved" | "conflict" | "invalid" | "unconfirmed" | undefined;
  private visible = false;

  constructor(
    private readonly host: SettingsElement,
    private readonly id: string,
    private readonly signIn: () => void,
  ) {
    this.policies = new ResourceController(host);
    this.destinations = new ResourceController(host);
    host.addController(this);
  }

  private get runtime() {
    return runtimeFor(this.host.ownerDocument);
  }

  private admin() {
    const visit = this.host.settings?.session;
    const current = this.runtime.session;
    if (
      visit?.access.role === "admin" &&
      current?.access.role === "admin" &&
      current.epoch === visit.epoch &&
      current.access.profile === visit.access.profile &&
      current.access.version === visit.access.version
    )
      return current;
    return undefined;
  }

  hostUpdate() {
    const visible = !!this.host.settings?.visible;
    const session = this.admin();
    if (this.session !== session) {
      this.session = session;
      this.reset();
      this.denied = false;
      this.policies.use(session ? this.runtime : undefined, powerAlerts);
    } else if (visible && !this.visible) {
      this.refresh();
    }
    this.visible = visible;
    this.watchDestinations();
    this.checkAccess();
  }

  private watchDestinations() {
    const choosing = this.draft?.enabled === true;
    if (choosing === this.choosingDestinations) return;
    this.choosingDestinations = choosing;
    this.destinations.use(choosing ? this.runtime : undefined, choosing ? recipients : undefined);
  }

  private checkAccess() {
    if (this.denied) return;
    for (const value of [this.policies.value, this.destinations.value]) {
      if (value?.status === "failed" && value.error instanceof SettingUnavailable) {
        this.deny(value.error);
        return;
      }
    }
  }

  hostUpdated() {
    if (!this.visible || !this.focus) return;
    const card = this.host.querySelector<HTMLElement>("#printer-power-alerts");
    (this.host.querySelector<HTMLElement>(`[data-power-focus="${this.focus}"]`) ?? card)?.focus();
    this.focus = "";
  }

  hostDisconnected() {
    this.session = undefined;
    this.reset();
  }

  refresh() {
    if (!this.session || this.busy || this.denied) return;
    this.policies.retry();
    this.destinations.retry();
  }

  private reset() {
    this.draft = undefined;
    this.busy = false;
    this.panel = "edit";
    this.result = undefined;
    this.focus = "";
  }

  private deny(error: SettingUnavailable) {
    this.reset();
    this.denied = true;
    if (error.status === 401) this.signIn();
  }

  private open(printer: PrinterPower) {
    const saved = printer.policy;
    this.result = undefined;
    this.draft = {
      printer: printer.id,
      revision: saved?.revision ?? null,
      enabled: saved?.enabled ?? false,
      binding: saved?.binding ?? "",
      source_revision: saved?.source_revision ?? "",
      threshold: saved ? String(saved.threshold) : "",
      destinations: saved?.destinations ?? [],
      message: saved?.message ?? DEFAULT_MESSAGE,
    };
    this.go("edit", "card");
  }

  private close = () => {
    if (this.busy) return;
    const id = this.draft?.printer;
    this.reset();
    this.focus = id ?? "card";
    this.host.requestUpdate();
  };

  private go(panel: Panel, focus = "card") {
    this.panel = panel;
    this.focus = focus;
    this.host.requestUpdate();
  }

  private change = (patch: Partial<view.Draft>) => {
    if (!this.draft || this.busy) return;
    this.draft = { ...this.draft, ...patch };
    this.result = undefined;
    if (patch.binding) this.focus = "threshold";
    this.host.requestUpdate();
  };

  private async save(input: PowerEdit) {
    const draft = this.draft;
    if (!draft || this.busy || this.session !== this.admin() || !this.session) return;
    this.busy = true;
    this.host.requestUpdate();
    try {
      const result = await this.runtime.mutate(savePowerAlert, input);
      if (this.draft !== draft) return;
      this.saved(result.status);
    } catch (error) {
      if (this.draft !== draft) return;
      this.saveFailed(error);
    }
    this.host.requestUpdate();
  }

  private saved(status: NonNullable<PowerAlertEditor["result"]>) {
    this.busy = false;
    if (status === "saved") this.close();
    this.result = status;
  }

  private saveFailed(error: unknown) {
    this.busy = false;
    if (error instanceof SettingUnavailable) this.deny(error);
    else this.result = "unconfirmed";
  }

  private escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !this.draft || this.busy) return;
    event.stopPropagation();
    if (this.panel === "edit") this.close();
    else if (this.panel === "preview") this.go("message", "message");
    else this.go("edit", this.panel === "review" ? "review" : "message-open");
  };

  render() {
    if (!this.session || this.denied) return nothing;
    const reading = this.policies.value;
    switch (reading?.status) {
      case "not-installed":
      case "signed-out":
        return nothing;
      case "failed":
        return this.recover("Could not read printer power alerts.");
      case "ready":
        return reading.data ? this.renderReady(reading.data, !!reading.refreshing) : nothing;
      default:
        return this.card("Printer power alerts", html`<p>Loading printer power alerts…</p>`);
    }
  }

  private renderReady(printers: readonly PrinterPower[], refreshing: boolean) {
    const draft = this.draft;
    if (!draft) return this.overview(printers);
    const printer = printers.find(({ id }) => id === draft.printer);
    const changed = !this.busy && (printer?.policy?.revision ?? null) !== draft.revision;
    if (!printer || changed || this.result === "conflict")
      return this.recover("The alert, meter or destinations changed. Reload and review them again.");
    if (this.result === "unconfirmed")
      return this.recover("Could not confirm the save. Reload to check the current settings.");
    return this.editor(printer, draft, refreshing);
  }

  private overview(printers: readonly PrinterPower[]) {
    return this.card(
      "Printer power alerts",
      html`
      ${this.result === "saved" ? html`<p role="status">Power alert saved.</p>` : nothing}
      ${
        printers.length
          ? repeat(
              printers,
              ({ id }) => id,
              (printer) => html`
        <div class="printers-settings-alert-row">
          <strong>${printer.name}</strong><span class="printers-settings-note">${view.summary(printer)}</span>
          ${view.action(`Edit power alert for ${printer.name}`, () => this.open(printer), printer.id, false, !printer.meter && !printer.policy)}
        </div>`,
            )
          : html`<p>Add a printer and assign a watt meter before setting up an alert.</p>`
      }`,
    );
  }

  private editor(printer: PrinterPower, draft: view.Draft, refreshing: boolean) {
    const editor = this.editContext(printer, draft, refreshing);
    const config = view.configuration(draft, printer, editor.list);
    const blocked = editor.busy || (draft.enabled ? !config : !printer.policy?.enabled);
    switch (this.panel) {
      case "review":
        return this.review(editor, { id: draft.printer, revision: draft.revision, configuration: config }, blocked);
      case "message":
      case "preview":
        return this.messageEditor(printer.name);
      case "edit":
        return this.editCard(editor, blocked);
    }
  }

  private editContext(printer: PrinterPower, draft: view.Draft, refreshing: boolean): view.Editor {
    const recipients = this.destinations.value;
    const ready = recipients?.status === "ready" ? recipients : undefined;
    return {
      id: this.id,
      printer,
      draft,
      list: ready?.data,
      busy: this.busy || refreshing || !!ready?.refreshing,
      change: this.change,
    };
  }

  private editCard(editor: view.Editor, blocked: boolean) {
    return html`${this.card(
      "Printer power alerts",
      html`
      ${view.editFields(editor)}
      <div class="printers-settings-alert-actions">
        ${view.action("Review", () => this.go("review"), "review", true, blocked)}
        ${view.action("Cancel", this.close, "cancel")}
        ${this.destinations.value?.status === "failed" ? view.action("Reload destinations", () => this.destinations.retry(), "reload-destinations") : nothing}
      </div>`,
    )}
      ${
        editor.draft.enabled
          ? view.delivery(editor, () => {
              this.message = editor.draft.message;
              this.go("message", "message");
            })
          : nothing
      }`;
  }

  private review(editor: view.Editor, input: PowerEdit, blocked: boolean) {
    return this.card(
      "Review power alert",
      html`
      ${view.review(editor)}
      ${blocked && !this.busy ? banner("Review the current meter and enabled destinations before saving.") : nothing}
      ${this.result === "invalid" ? banner("Check the threshold, message and selected destinations.") : nothing}
      ${this.busy ? html`<p role="status">Saving power alert…</p>` : nothing}
      <div class="printers-settings-alert-actions">
        ${view.action("Save alert", () => void this.save(input), "save", true, blocked)}
        ${view.action("Edit", () => this.go("edit", "review"), "edit", false, this.busy)}
      </div>`,
    );
  }

  private messageEditor(printer: string) {
    if (this.panel === "preview")
      return this.card(
        "Preview only",
        html`
      <p>${view.preview(this.message, printer)}</p><p class="quiet">Sample watts. Nothing was sent.</p>
      <div class="printers-settings-alert-actions">
        ${view.action(
          "Apply to draft",
          () => {
            this.change({ message: this.message });
            this.go("edit", "message-open");
          },
          "apply",
          true,
        )}
        ${view.action("Edit", () => this.go("message", "message"), "message-edit")}
      </div>`,
      );
    return this.card(
      "Power alert message",
      html`
      ${view.messageField(this.id, this.message, (message) => {
        this.message = message;
        this.host.requestUpdate();
      })}
      <div class="printers-settings-alert-actions">
        ${view.action("Preview", () => this.go("preview"), "preview", true, !validTemplate(this.message, WATTS))}
        ${view.action("Cancel", () => this.go("edit", "message-open"), "message-cancel")}
      </div>`,
    );
  }

  private recover(text: string) {
    return this.card(
      "Printer power alerts",
      html`${banner(text)}
      ${view.action(
        "Reload power alerts",
        () => {
          this.close();
          this.refresh();
        },
        "reload",
      )}`,
    );
  }

  private card(title: string, content: TemplateResult) {
    return html`<section id="printer-power-alerts" tabindex="-1" class="settings-page-card printers-settings-power-alert-card"
      aria-labelledby=${this.id} @keydown=${this.escape}>${view.heading(this.id, title)}${content}</section>`;
  }
}
