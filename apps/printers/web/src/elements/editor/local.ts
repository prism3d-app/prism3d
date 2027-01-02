import type { BrowserRuntime, ReadValue } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { machine } from "../../fleet-data/machine";
import type { BambuControls, Printer, PrinterModel } from "../../fleet-data/printers";
import { checkPanels, editControls } from "./bambu/panels";
import { BambuSetup } from "./bambu/state";
import { CameraFields } from "./camera/fields";
import { notices, type PrinterDraft, printerDraft, savePrinter } from "./local-api";
import { identityFields, keyField } from "./local-fields";
import { Picker } from "./picker";
import { availableTypes, type PrinterType, typeOf } from "./printer-types";
import { prusaChoice } from "./prusa/choice";
import { signInAgain } from "./requests";
import { answer, banner, button, formOf, heading, type Problem } from "./view";

export type EditorHost = {
  runtime: BrowserRuntime;
  document: Document;
  id: string;
  update(): void;
  close(notice?: string): void;
};

/** The model a new printer starts on, where its connection offers it; else the first listed. */
const startingModels = ["snapmaker-u1", "prusa-core-one", "bambu-x1c"];

export class LocalEditor {
  private readonly typePicker: Picker;
  private readonly modelPicker: Picker;
  private readonly bambu: BambuSetup;
  private readonly visit = new AbortController();
  private protocol: string | undefined;
  private choosingPrusa = false;
  private model: string | undefined;
  private camera: { protocol: string; fields: CameraFields } | undefined;
  private error: Problem | undefined;
  private busy = false;
  private forget = false;

  constructor(
    private readonly host: EditorHost,
    private readonly openPrusa: () => void,
    private readonly initial?: Printer,
  ) {
    this.model = initial?.model.id;
    this.typePicker = new Picker(host.update);
    this.modelPicker = new Picker(host.update);
    this.bambu = new BambuSetup(host, initial);
  }

  dispose() {
    this.visit.abort();
    this.bambu.dismiss();
    this.camera?.fields.dispose();
  }

  private chooseType(value: string) {
    if (this.busy) return;
    this.protocol = value;
    this.error = this.model = undefined;
    this.modelPicker.reset();
    this.bambu.dismiss();
  }

  private leavePrusaChoice = (action: "back" | "prusalink") => {
    this.choosingPrusa = false;
    if (action === "prusalink") this.chooseType(action);
    this.host.update();
    queueMicrotask(() => this.host.document.getElementById(`${this.host.id}-type`)?.focus());
  };

  private async save(draft: PrinterDraft) {
    if (this.busy) return;
    this.busy = true;
    this.error = undefined;
    this.host.update();
    const session = this.host.runtime.session;
    const outcome = await savePrinter(this.host.runtime, this.visit.signal, draft, this.initial?.id);
    if (this.visit.signal.aborted || this.host.runtime.session !== session) return;
    this.busy = false;
    if (outcome.ok) return this.host.close();
    if (outcome.problem.code === "gone" && this.initial) return this.host.close(outcome.problem.message);
    if (outcome.problem.code === "signedOut") signInAgain(this.host.runtime, this.host.document);
    if (draft.bambu_controls) {
      if (this.initial) this.bambu.refused();
      else this.bambu.dismiss();
    }
    const { message, code } = outcome.problem;
    this.error = {
      code,
      message: !this.initial && draft.bambu_controls ? `${message} Check the connection again before saving.` : message,
    };
    this.host.update();
  }

  private submit(event: Event, bambu: boolean) {
    const form = formOf(event);
    if (!form || this.busy || this.bambu.step.kind !== "fields" || this.bambu.manual || !form.reportValidity()) return;
    if (bambu && !this.initial) void this.bambu.check(printerDraft(form));
    else void this.save(bambu ? this.bambu.editDraft(form) : printerDraft(form));
  }

  private choose = (controls: BambuControls) => {
    if (this.busy) return;
    if (this.initial) return this.bambu.choose(controls);
    const step = this.bambu.step;
    if (step.kind !== "result" || (controls === "manual" && this.bambu.manual !== "checked")) return;
    void this.save({ ...step.draft, bambu_controls: controls });
  };

  private recheck = (event: MouseEvent) => {
    const form = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget.form : null;
    if (!form?.reportValidity() || this.busy) return;
    this.error = undefined;
    void this.bambu.check(printerDraft(form));
  };

  private connectionInput = (event: Event) => {
    if (event.target instanceof HTMLInputElement && event.currentTarget instanceof HTMLFormElement)
      this.bambu.change(event.currentTarget, event.target);
  };

  private cameraFor(protocol?: string) {
    if (protocol !== this.camera?.protocol) {
      this.camera?.fields.dispose();
      this.camera = protocol
        ? {
            protocol,
            fields: new CameraFields(this.host, protocol, this.initial),
          }
        : undefined;
    }
    return this.camera?.fields;
  }

  private typeField(loading: boolean, types: readonly PrinterType[], type?: PrinterType) {
    const { initial, busy, host } = this;
    if (initial)
      return html`<div class="printers-editor-field"><span>Printer type</span><strong>${type?.name ?? initial.model.protocol}</strong>
        <span class="printers-editor-hint">The type cannot change. Remove the printer and add it again to change it.</span></div>`;
    const items = types.map(({ protocol, name, description }) => ({ id: protocol, title: name, detail: description }));
    // Account setup does not depend on the local model catalog.
    if (!items.length) items.push({ id: "local", title: "Local printer", detail: "" });
    if (!items.some(({ id }) => id === "prusalink"))
      items.push({ id: "prusalink", title: "Prusa", detail: "Prusa Connect through your own account" });
    return html`${this.typePicker.render({
      id: `${host.id}-type`,
      label: "Printer type",
      value: type?.protocol ?? "local",
      disabled: busy,
      items,
      choose: (value) => {
        if (value === "prusalink") this.choosingPrusa = true;
        else this.chooseType(value);
      },
    })}
    ${!types.length && !loading ? html`<p class="printers-editor-hint" role="status" data-state="models-unavailable">${notices.noModels}</p>` : nothing}`;
  }

  private modelField(catalog: readonly PrinterModel[]) {
    const saved = this.initial?.model;
    if (!catalog.length) return saved ? html`<input type="hidden" name="model" value=${saved.id}>` : nothing;
    const models = saved && !catalog.some(({ id }) => id === saved.id) ? [saved, ...catalog] : catalog;
    return this.modelPicker.render({
      id: `${this.host.id}-model`,
      label: "Model",
      name: "model",
      value: this.model ?? models.find(({ id }) => startingModels.includes(id))?.id,
      disabled: this.busy,
      hint: "Sets the drawing on the card. Toolheads and temperatures are read from the printer.",
      items: models.map(({ id, name, title, brand, description, drawing }) => ({
        id,
        title: title ?? name,
        detail: description,
        group: brand ?? undefined,
        art: machine({ id, drawing }, 40),
      })),
      choose: (id) => {
        this.model = id;
        this.host.update();
      },
    });
  }

  render(models: ReadValue<readonly PrinterModel[]> | undefined, latest?: Printer) {
    const catalog = answer(models) ?? [];
    const types = availableTypes(catalog);
    const type = this.initial
      ? typeOf(this.initial.model.protocol)
      : (types.find(({ protocol }) => protocol === this.protocol) ?? types[0]);
    const protocol = type?.protocol;
    const bambu = protocol === "bambu";
    if (bambu && latest) this.bambu.fleet(latest);
    const camera = this.cameraFor(protocol);
    const options = catalog.filter((model) => model.protocol === protocol);
    const canLink = types.some((type) => type.protocol === "prusalink");
    return html`
      ${this.choosingPrusa ? prusaChoice(this.host.id, canLink, this.leavePrusaChoice, this.openPrusa) : nothing}
      <section ?data-unsaved=${this.bambu.staged} ?hidden=${this.choosingPrusa || this.bambu.step.kind !== "fields" || Boolean(this.bambu.manual)}>
        ${localHeading(this.initial, type)}
        <form class="printers-editor-form" data-details @submit=${(event: Event) => this.submit(event, bambu)}
          @input=${this.connectionInput} @change=${this.connectionInput}>
          ${this.typeField(models?.status === "loading" || !models, types, type)}
          ${identityFields(this.host.id, this.initial, type)}
          ${keyField(this.host.id, this.initial, type, this.forget, (value) => {
            this.forget = value;
            this.host.update();
          })}
          ${protocol !== "moonraker" ? keyed(protocol, camera?.render(latest)) : nothing}
          ${keyed(protocol, this.modelField(options))}
          ${protocol === "moonraker" ? keyed(protocol, camera?.render(latest)) : nothing}
          ${bambu && this.initial ? editControls(this.bambu, this.busy, this.recheck) : nothing}
          ${banner(this.bambu.notice ?? this.error)}
          <div class="printers-editor-actions">
            ${button("Cancel", () => this.host.close())}
            <button type="submit" data-action="primary" ?disabled=${this.busy}>${connectLabel(this.busy, Boolean(this.initial), bambu)}</button>
          </div>
        </form>
      </section>
      ${checkPanels(this.bambu, {
        editing: Boolean(this.initial),
        busy: this.busy,
        choose: this.choose,
        cancel: this.initial ? this.bambu.dismiss : () => this.host.close(),
      })}
    `;
  }
}

function connectLabel(busy: boolean, editing: boolean, bambu: boolean) {
  if (busy) return "Checking the printer…";
  return editing ? "Save changes" : bambu ? "Check connection" : "Connect";
}

function localHeading(printer: Printer | undefined, type?: PrinterType) {
  return printer
    ? heading(
        "Edit printer",
        `Change how Prism3D reaches ${printer.name}. A new ${type?.tested ?? "address or API key"} is tested before it is saved.`,
      )
    : heading(
        "Add printer",
        "Choose the printer type, then how Prism3D reaches it. It is saved only if the printer answers.",
      );
}
