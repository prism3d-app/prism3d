import { type BrowserRuntime, ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import type { FittedPrinter } from "../../fleet-data/fitted-parts";
import { freshParts, type ReadAnswer, readyData } from "../../fleet-data/parts";
import { authorNamesResource } from "./api";
import { fittedLayout, fittedOverview, plateChanged, platePicker } from "./fitted-view";
import { individualParts, type ListedPart, type MoveResult } from "./individual-api";
import { mayAssign, returnLabel, submitMove } from "./individual-move";
import { fittedOn, type PlateChoices, plateChoices } from "./plate-choices";
import { readStatus } from "./presentation";

type Screen = { kind: "fitted" | "pick" } | { kind: "saved"; name: string; returned: string | undefined };

const refusals: Record<Exclude<MoveResult, "moved">, string> = {
  changed: "A part or position changed. Review the current plates and choose again.",
  invalid: "That plate change was refused.",
  no_access: "This session can no longer change parts on this printer.",
  unconfirmed: "Could not confirm the change. Check which plate is now recorded before trying again.",
};

export class FittedEditor {
  private readonly parts: ResourceController<ReadAnswer<ListedPart[]>>;
  private readonly authors: ResourceController<ReadonlyMap<string, string>>;
  private authorsKey = "";
  private printer: FittedPrinter | undefined;
  private screen: Screen = { kind: "fitted" };
  private busy = false;
  private error: string | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
  ) {
    this.parts = new ResourceController(host);
    this.authors = new ResourceController(host);
  }

  observe(runtime: BrowserRuntime, printer: FittedPrinter | undefined) {
    if (this.printer !== printer) {
      this.reset();
      if (printer) {
        this.printer = printer;
        this.parts.use(runtime, individualParts);
        this.focus("[data-fitted-title]");
      }
    }
    if (printer) this.observeAuthors(runtime, printer);
  }

  private observeAuthors(runtime: BrowserRuntime, printer: FittedPrinter) {
    const parts = fittedOn(readyData(this.parts.value) ?? [], printer);
    const ids = [
      ...new Set(parts.flatMap(({ fitted_source: source }) => (source?.kind === "person" ? [source.profile_id] : []))),
    ].sort();
    const key = ids.join(",");
    if (this.authorsKey === key) return;
    this.authorsKey = key;
    this.authors.use(runtime, ids.length ? authorNamesResource(ids) : undefined);
  }

  reset() {
    if (this.printer) this.parts.use(undefined, undefined);
    if (this.authorsKey) this.authors.use(undefined, undefined);
    this.authorsKey = "";
    this.printer = undefined;
    this.busy = false;
    this.error = undefined;
    this.screen = { kind: "fitted" };
  }

  private close = () => {
    if (!this.busy) this.host.dispatchEvent(new CustomEvent("printers-fitted-close", { bubbles: true }));
  };

  private show(screen: Screen) {
    this.error = undefined;
    this.screen = screen;
    this.focus("[data-fitted-title]");
    this.host.requestUpdate();
  }

  private back = () => this.show({ kind: "fitted" });
  private pick = () => this.show({ kind: "pick" });

  private async select(plate: ListedPart, { place, current }: PlateChoices) {
    const runtime = runtimeFor(this.host.ownerDocument);
    const session = runtime.session;
    if (this.busy || !mayAssign(session, place.printer_id)) return;
    const screen = this.screen;
    this.busy = true;
    this.error = undefined;
    this.host.requestUpdate();
    const result = await submitMove(runtime, plate, current ? { place, occupant: current } : { place });
    if (this.screen !== screen || runtime.session !== session || !this.host.isConnected) return;
    this.busy = false;
    this.finish(result, plate, current);
  }

  private finish(result: MoveResult, plate: ListedPart, current: ListedPart | undefined) {
    if (result === "moved") {
      this.show({
        kind: "saved",
        name: plate.details.name,
        returned: current ? `${current.details.name} went back to ${returnLabel(current)}` : undefined,
      });
    } else {
      this.error = refusals[result];
      this.parts.retry();
      this.focus("[data-fitted-error]");
      this.host.requestUpdate();
    }
  }

  render(session: Session | null) {
    const printer = this.printer;
    if (!printer) return nothing;
    const screen = this.screen;
    if (screen.kind === "saved")
      return fittedLayout(
        "Plate changed",
        this.close,
        false,
        plateChanged(printer.name, screen.name, screen.returned, this.back, this.close),
      );
    return this.renderInventory(printer, session);
  }

  private renderInventory(printer: FittedPrinter, session: Session | null) {
    const read = this.parts.value;
    const parts = readyData(read);
    const canEdit = mayAssign(session, printer.id);
    const choices = parts ? plateChoices(parts, printer) : undefined;
    const view = this.content(printer, parts, canEdit, choices, freshParts(read) && !this.busy);
    const title = this.screen.kind === "pick" ? "Change the plate" : `Fitted · ${printer.name}`;
    return fittedLayout(
      title,
      this.close,
      this.busy,
      html`${readStatus(read, "printer parts", () => this.parts.retry())}
      ${this.error ? html`<p class="banner" tabindex="-1" role="alert" data-fitted-error>${this.error}</p>` : nothing}
      ${view}`,
    );
  }

  private content(
    printer: FittedPrinter,
    parts: readonly ListedPart[] | undefined,
    canEdit: boolean,
    choices: PlateChoices | undefined,
    ready: boolean,
  ) {
    const doc = this.host.ownerDocument;
    const editable = canEdit && ready ? choices : undefined;
    if (this.screen.kind === "pick") {
      const select = editable ? (plate: ListedPart) => void this.select(plate, editable) : undefined;
      return platePicker(printer, choices, doc, select, this.back, this.busy);
    }
    if (!parts) return nothing;
    const authors = this.authors.value;
    return fittedOverview(
      fittedOn(parts, printer),
      doc,
      { close: this.close, ...(editable ? { choose: this.pick } : {}) },
      choices,
      canEdit,
      authors?.status === "ready" ? authors.data : undefined,
    );
  }
}
