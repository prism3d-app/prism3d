import {
  type BrowserRuntime,
  type ReadValue,
  ResourceController,
  runtimeFor,
  type Session,
} from "@prism3d/shared/runtime";
import { html, type LitElement, nothing, type TemplateResult } from "lit";
import { type ReadAnswer, readyData } from "../../fleet-data/parts";
import type { PrinterModel } from "../../fleet-data/printers";
import { modelsResource } from "../../fleet-data/resources";
import { authorNamesResource } from "./api";
import {
  type IndividualDetail,
  individualDetail,
  individualParts,
  type ListedPart,
  type MoveResult,
  type PrinterOption,
  partPrinters,
} from "./individual-api";
import { canMoveFrom, type Destination, mayAssign, movedMessage, moveScreen, submitMove } from "./individual-move";
import { individualCards, individualList, refersToPrinter } from "./individual-view";
import { heading, readStatus } from "./presentation";

const errors: Record<Exclude<MoveResult, "moved">, string> = {
  changed: "The part or position changed. Review the current locations before trying again.",
  invalid: "That move was refused. Check the destination and try again.",
  no_access: "This session is not allowed to make that move.",
  unconfirmed: "Could not confirm the move. Check the part's current location and history before trying again.",
};

function fresh<T>(read: ReadValue<ReadAnswer<T>> | undefined) {
  return read?.status === "ready" && !read.refreshing && read.data.status === "ready";
}

export class IndividualParts {
  private readonly list: ResourceController<ReadAnswer<ListedPart[]>>;
  private readonly detail: ResourceController<ReadAnswer<IndividualDetail>>;
  private readonly printers: ResourceController<ReadAnswer<PrinterOption[]>>;
  private readonly models: ResourceController<PrinterModel[]>;
  private readonly authors: ResourceController<ReadonlyMap<string, string>>;
  private active = false;
  private id: string | undefined;
  private namesKey = "";
  private readPrinters = false;
  private readModels = false;
  private draft: IndividualDetail | undefined;
  private destination: Destination | undefined;
  private saving = false;
  private feedback: { text: string; error: boolean } | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
  ) {
    this.list = new ResourceController(host);
    this.detail = new ResourceController(host);
    this.printers = new ResourceController(host);
    this.models = new ResourceController(host);
    this.authors = new ResourceController(host);
  }

  private get runtime() {
    return runtimeFor(this.host.ownerDocument);
  }

  observe(runtime: BrowserRuntime, active: boolean) {
    if (active !== this.active) {
      this.active = active;
      this.list.use(runtime, active ? individualParts : undefined);
    }
    if (active) this.observeReferences(runtime, readyData(this.list.value) ?? [], readyData(this.detail.value));
    else this.observeReferences(runtime, [], undefined);
  }

  private observeReferences(
    runtime: BrowserRuntime,
    parts: readonly ListedPart[],
    detail: IndividualDetail | undefined,
  ) {
    const wantPrinters = this.draft !== undefined || refersToPrinter(parts, detail);
    if (wantPrinters !== this.readPrinters) {
      this.readPrinters = wantPrinters;
      this.printers.use(runtime, wantPrinters ? partPrinters : undefined);
    }
    const wantModels = parts.some(({ details }) => details.fit.kind === "models");
    if (wantModels !== this.readModels) {
      this.readModels = wantModels;
      this.models.use(runtime, wantModels ? modelsResource : undefined);
    }
    this.observeAuthors(runtime, detail);
  }

  private observeAuthors(runtime: BrowserRuntime, detail: IndividualDetail | undefined) {
    const ids = [
      ...new Set(detail?.history.flatMap(({ actor }) => (actor.kind === "person" ? [actor.profile_id] : []))),
    ].sort();
    const key = ids.join(",");
    if (this.namesKey !== key) {
      this.namesKey = key;
      this.authors.use(runtime, ids.length ? authorNamesResource(ids) : undefined);
    }
  }

  reset() {
    this.id = undefined;
    this.draft = undefined;
    this.destination = undefined;
    this.saving = false;
    this.detail.use(undefined, undefined);
    this.feedback = undefined;
    this.observe(this.runtime, false);
  }

  private open = (id: string | undefined) => {
    this.id = id;
    this.detail.use(this.runtime, id ? individualDetail(id) : undefined);
    this.closeMove();
    this.feedback = undefined;
  };

  private closeMove() {
    this.draft = undefined;
    this.saving = false;
    this.select(undefined);
  }

  private backToDestinations = () => {
    this.list.retry();
    this.printers.retry();
    this.select(undefined);
  };

  private select = (destination: Destination | undefined) => {
    this.destination = destination;
    this.focus(this.draft ? "#part-move-title" : "h1");
    this.host.requestUpdate();
  };

  private startMove(detail: IndividualDetail) {
    this.draft = detail;
    this.feedback = undefined;
    this.list.retry();
    this.printers.retry();
    this.select(undefined);
  }

  private back = () => {
    const id = this.id;
    this.open(undefined);
    if (id) this.focus(`[data-part=${JSON.stringify(id)}]`);
  };

  private async save(draft: IndividualDetail, target: Destination, printers: readonly PrinterOption[]) {
    if (this.saving) return;
    const session = this.runtime.session;
    this.saving = true;
    this.host.requestUpdate();
    const result = await submitMove(this.runtime, draft, target);
    if (!this.host.isConnected || this.runtime.session !== session || this.draft !== draft) return;
    this.closeMove();
    this.feedback =
      result === "moved"
        ? { text: movedMessage(target, printers), error: false }
        : { text: errors[result], error: true };
  }

  private author(actor: IndividualDetail["history"][number]["actor"], session: Session | null) {
    if (actor.kind === "printer") return "Reported by the printer";
    const names = this.authors.value;
    return (
      (names?.status === "ready" ? names.data.get(actor.profile_id) : undefined) ??
      (session?.access.profile === actor.profile_id ? "You" : "Unknown profile")
    );
  }

  private notice() {
    if (!this.feedback) return nothing;
    const { text, error } = this.feedback;
    return error
      ? html`<p class="banner" role="alert">${text}</p>`
      : html`<p class="printers-parts-receipt" role="status">${text}</p>`;
  }

  render(toolbar: TemplateResult, session: Session | null) {
    const read = this.list.value;
    const parts = readyData(read);
    const printers = readyData(this.printers.value) ?? [];
    const models = this.models.value?.status === "ready" ? this.models.value.data : [];
    if (!this.id) {
      return html`${heading()}${toolbar}${readStatus(read, "parts", () => this.list.retry())}
        ${parts ? individualList(parts, printers, models, this.open) : nothing}`;
    }
    if (this.draft) return this.renderMove(this.draft, parts ?? [], printers, session);
    const named = parts?.find(({ id }) => id === this.id);
    return this.renderDetail(named, printers, models, session);
  }

  private renderDetail(
    named: ListedPart | undefined,
    printers: readonly PrinterOption[],
    models: readonly PrinterModel[],
    session: Session | null,
  ) {
    const detail = readyData(this.detail.value);
    const part = detail?.part ?? named;
    const move =
      detail && detail.part.place.kind !== "retired" && fresh(this.detail.value) && canMoveFrom(detail, session)
        ? () => this.startMove(detail)
        : undefined;
    return html`
      ${heading(part?.details.name ?? "Part details", { label: "Parts & supplies", go: this.back, disabled: false })}
      ${this.notice()}${readStatus(this.detail.value, "part", () => this.detail.retry())}
      ${detail ? individualCards(detail, printers, models, (actor) => this.author(actor, session), move) : nothing}
    `;
  }

  private renderMove(
    draft: IndividualDetail,
    parts: readonly ListedPart[],
    printers: readonly PrinterOption[],
    session: Session | null,
  ) {
    return moveScreen({
      choices: {
        detail: draft,
        parts,
        printers: printers.filter(({ id }) => mayAssign(session, id)),
        canFit: fresh(this.list.value) && fresh(this.printers.value),
        choose: this.select,
      },
      target: this.destination,
      printers,
      saving: this.saving,
      status: html`${readStatus(this.printers.value, "printer positions", () => this.printers.retry())}
        ${readStatus(this.list.value, "parts", () => this.list.retry())}`,
      cancel: () => this.closeMove(),
      back: this.backToDestinations,
      save: (target) => {
        void this.save(draft, target, printers);
      },
    });
  }
}
