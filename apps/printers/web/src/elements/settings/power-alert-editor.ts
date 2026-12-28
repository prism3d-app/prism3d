import { ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, nothing, type ReactiveController, type TemplateResult } from "lit";
import { type Recipient, recipients } from "../../settings/job-alerts";
import { type PowerEdit, type PrinterPower, powerAlerts, savePowerAlert } from "../../settings/power-alerts";
import { SettingUnavailable } from "../../settings/preferences";
import type { SettingsElement } from "../../settings/view";
import { type Panel, powerPanel, reviewError } from "./power-alert-panels";
import * as view from "./power-alert-view";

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

  private open = (printer: PrinterPower) => {
    this.result = undefined;
    this.draft = view.draftFor(printer);
    this.go("edit", "card");
  };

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
    if (!draft) return this.card("Printer power alerts", view.overview(printers, this.result === "saved", this.open));
    const printer = printers.find(({ id }) => id === draft.printer);
    const error = reviewError(draft, printer, this.result, this.busy);
    if (error || !printer) return this.recover(error ?? "This printer is no longer available.");
    return powerPanel(this.panel, this.editContext(printer, draft, refreshing), {
      card: this.card,
      go: (panel, focus) => this.go(panel, focus),
      close: this.close,
      reloadDestinations: this.destinations.value?.status === "failed" ? () => this.destinations.retry() : undefined,
      message: this.message,
      setMessage: this.setMessage,
      saving: this.busy,
      invalid: this.result === "invalid",
      save: (input) => void this.save(input),
    });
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

  private setMessage = (message: string) => {
    this.message = message;
    this.host.requestUpdate();
  };

  private recover(text: string) {
    return this.card(
      "Printer power alerts",
      view.recovery(text, () => {
        this.close();
        this.refresh();
      }),
    );
  }

  private card = (title: string, content: TemplateResult) => {
    return html`<section id="printer-power-alerts" tabindex="-1" class="settings-page-card printers-settings-power-alert-card"
      aria-labelledby=${this.id} @keydown=${this.escape}>${view.heading(this.id, title)}${content}</section>`;
  };
}
