import { type BrowserRuntime, ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import type { FittedPrinter } from "../../fleet-data/fitted-parts";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
import { fittedLayout, fittedOverview, plateChanged, platePicker } from "./fitted-view";
import { individualParts, type ListedPart, type MoveResult, moveIndividualPart } from "./individual-api";
import { mayAssign } from "./individual-move";
import { fittedOn, type PlateChoices, plateChoices, returnTo } from "./plate-choices";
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
  private printer: FittedPrinter | undefined;
  private screen: Screen = { kind: "fitted" };
  private pending: object | undefined;
  private error: string | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
  ) {
    this.parts = new ResourceController(host);
  }

  observe(runtime: BrowserRuntime, printer: FittedPrinter | undefined) {
    if (this.printer === printer) return;
    this.reset();
    if (!printer) return;
    this.printer = printer;
    this.parts.use(runtime, individualParts);
    this.focus("[data-fitted-title]");
  }

  reset() {
    if (this.printer) this.parts.use(undefined, undefined);
    this.printer = undefined;
    this.pending = undefined;
    this.error = undefined;
    this.screen = { kind: "fitted" };
  }

  private close = () => {
    if (!this.pending) this.host.dispatchEvent(new CustomEvent("printers-fitted-close", { bubbles: true }));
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
    if (this.pending || !mayAssign(session, place.printer_id)) return;
    const draft = {
      id: plate.id,
      revision: plate.revision,
      destination: place,
      ...(current ? { replacement: { id: current.id, revision: current.revision } } : {}),
    };
    this.pending = draft;
    this.error = undefined;
    this.host.requestUpdate();
    const result = await runtime.mutate(moveIndividualPart, draft).catch(() => "unconfirmed" as const);
    if (this.pending !== draft || runtime.session !== session || !this.host.isConnected) return;
    this.pending = undefined;
    if (result === "moved") {
      this.show({
        kind: "saved",
        name: plate.details.name,
        returned: current ? `${current.details.name} went back to ${returnTo(current)}` : undefined,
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
    const busy = !!this.pending;
    if (screen.kind === "saved")
      return fittedLayout(
        "Plate changed",
        this.close,
        busy,
        plateChanged(printer.name, screen.name, screen.returned, this.back, this.close),
      );
    const read = this.parts.value;
    const parts = readyData(read);
    const canEdit = mayAssign(session, printer.id);
    const choices = parts ? plateChoices(parts, printer) : undefined;
    const fresh = read?.status === "ready" && !read.refreshing && read.data.status === "ready";
    const view = this.content(printer, parts, canEdit, choices, fresh && !busy);
    const title = screen.kind === "pick" ? "Change the plate" : `Fitted · ${printer.name}`;
    return fittedLayout(
      title,
      this.close,
      busy,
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
    if (this.screen.kind === "pick") {
      const select = canEdit && ready && choices ? (plate: ListedPart) => void this.select(plate, choices) : undefined;
      return platePicker(printer, choices, doc, select, this.back, !!this.pending);
    }
    if (!parts) return nothing;
    return fittedOverview(
      fittedOn(parts, printer),
      doc,
      { close: this.close, ...(canEdit && ready && choices ? { choose: this.pick } : {}) },
      choices,
      canEdit,
    );
  }
}
