import { type BrowserRuntime, ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import {
  type FleetLayout,
  type FleetPreference,
  fleetPreference,
  type MaintenanceGroup,
  type MaintenancePreference,
  maintenanceGroups,
  maintenancePreference,
  saveFleet,
  saveMaintenance,
} from "../../settings/preferences";
import { answer, type SettingsElement, SettingsModal } from "../../settings/view";
import * as cards from "./cards";
import { omitted, type PreferenceEdits, profileChanged } from "./edits";

/** The two profile defaults share a card, but one can fail independently of the other. */
export class FleetDisplay {
  private readonly fleet: ResourceController<FleetPreference | null>;
  private readonly maintenance: ResourceController<MaintenancePreference | null>;
  private readonly modal: SettingsModal;
  private opener: FleetPreference | undefined;

  constructor(
    host: SettingsElement,
    private readonly id: string,
    private readonly edits: PreferenceEdits,
  ) {
    this.fleet = new ResourceController(host);
    this.maintenance = new ResourceController(host);
    this.modal = new SettingsModal(host);
  }

  bind(runtime: BrowserRuntime | undefined) {
    this.close();
    this.fleet.use(runtime, runtime ? fleetPreference : undefined);
    this.maintenance.use(runtime, runtime ? maintenancePreference : undefined);
  }

  refresh() {
    this.fleet.retry();
    this.maintenance.retry();
  }

  close() {
    this.opener = undefined;
  }

  get available() {
    return !omitted(this.fleet.value) || !omitted(this.maintenance.value);
  }

  render() {
    if (!this.available) return nothing;
    return cards.card(
      "fleet-display",
      "Your profile",
      this.id,
      html`${this.fleetRow()}${this.maintenanceRow()}`,
      "fleet-display-settings",
    );
  }

  private fleetRow() {
    const read = this.fleet.value;
    if (omitted(read)) return nothing;
    if (read?.status === "failed" || this.edits.state("fleet").verify) {
      return this.edits.readError("fleet", this.fleet, "Could not read the default view.");
    }
    const current = answer(read);
    return current ? this.fleetView(current) : html`<p role="status">Loading the default view…</p>`;
  }

  private fleetView(current: FleetPreference) {
    const pending = !!this.edits.state("fleet").pending;
    const feedback = this.edits.feedback("fleet");
    return html`${cards.fleetControls(this.id, current, pending, (event) => {
      this.modal.remember(event.currentTarget);
      this.opener = current;
      this.edits.clear("fleet");
    })}${
      this.opener
        ? cards.fleetDialog(
            `${this.id}-default`,
            pending,
            feedback,
            (layout) => this.chooseFleet(layout),
            () => {
              if (this.edits.state("fleet").pending) return;
              this.close();
              this.edits.clear("fleet");
            },
          )
        : feedback
    }`;
  }

  private chooseFleet(layout: FleetLayout) {
    const current = this.opener;
    if (!current) return;
    void this.edits.save(
      "fleet",
      saveFleet,
      { current, layout },
      (result) => {
        this.close();
        return result.outcome === "profile-changed" ? profileChanged("default view") : undefined;
      },
      "Could not save the default view. Try again.",
    );
  }

  private maintenanceRow() {
    const read = this.maintenance.value;
    if (omitted(read)) return nothing;
    const state = this.edits.state("maintenance");
    if (read?.status === "failed" || state.verify) {
      return this.edits.readError("maintenance", this.maintenance, "Could not read the default maintenance view.");
    }
    const current = answer(read);
    if (!current) return html`<p role="status">Loading the default maintenance view…</p>`;
    const help = `${this.id}-maintenance-help`;
    return html`${this.edits.feedback("maintenance")}${cards.settingSelect(
      "Default maintenance view",
      current.group,
      cards.choices(maintenanceGroups),
      (group) => {
        if (group === "due" || group === "printer") this.chooseMaintenance(current, group);
      },
      !!state.pending,
      help,
    )}
    <p class="hint printers-settings-help" id=${help}>
      Choose how Maintenance opens for you. Changing Group by on that page doesn’t change this default.
    </p>`;
  }

  private chooseMaintenance(current: MaintenancePreference, group: MaintenanceGroup) {
    void this.edits.save(
      "maintenance",
      saveMaintenance,
      { current, group },
      (result) => (result.outcome === "profile-changed" ? profileChanged("default maintenance view") : undefined),
      "Could not save the default maintenance view. Try again.",
    );
  }
}
