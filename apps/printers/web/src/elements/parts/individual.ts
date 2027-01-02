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
import {
  type IndividualDetail,
  type IndividualPart,
  individualDetail,
  individualParts,
  type ListedPart,
  type MoveResult,
  type PrinterOption,
} from "./individual-api";
import { canMoveFrom, type Destination, mayAssign, movedMessage, moveScreen, submitMove } from "./individual-move";
import { IndividualReferences } from "./individual-references";
import { individualCards, individualList, partNotice } from "./individual-view";
import type { Section } from "./inventory-toolbar";
import { heading, readStatus } from "./presentation";
import { WearEditor } from "./wear-editor";

const errors: Record<Exclude<MoveResult, "moved">, string> = {
  changed: "The part or position changed. Review the current locations before trying again.",
  invalid: "That move was refused. Check the destination and try again.",
  no_access: "This session is not allowed to make that move.",
  unconfirmed: "Could not confirm the move. Check the part's current location and history before trying again.",
};

function isWorn({ worn, place }: ListedPart) {
  return worn && place.kind !== "retired";
}

function fresh<T>(read: ReadValue<ReadAnswer<T>> | undefined) {
  return read?.status === "ready" && !read.refreshing && read.data.status === "ready";
}

export class IndividualParts {
  private readonly list: ResourceController<ReadAnswer<ListedPart[]>>;
  private readonly detail: ResourceController<ReadAnswer<IndividualDetail>>;
  private readonly references: IndividualReferences;
  private readonly wear: WearEditor;
  private section: Section | undefined;
  private id: string | undefined;
  private draft: IndividualDetail | undefined;
  private destination: Destination | undefined;
  private saving = false;
  private feedback: { text: string; error: boolean } | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
    private readonly catalog: (part: IndividualPart) => void,
  ) {
    this.list = new ResourceController(host);
    this.detail = new ResourceController(host);
    this.references = new IndividualReferences(host);
    this.wear = new WearEditor(host, focus, () => {
      this.feedback = undefined;
    });
  }

  private get runtime() {
    return runtimeFor(this.host.ownerDocument);
  }

  observe(runtime: BrowserRuntime, section: Section | undefined) {
    if (section !== this.section) {
      this.section = section;
      this.list.use(runtime, section ? individualParts : undefined);
    }
    const parts = this.availableParts;
    this.references.observe(
      runtime,
      section === "parts" ? parts : section === "attention" ? parts.filter(isWorn) : [],
      section === "parts" ? readyData(this.detail.value) : undefined,
      this.draft !== undefined,
    );
  }

  reset(leave = true) {
    this.id = undefined;
    this.draft = undefined;
    this.wear.reset();
    this.destination = undefined;
    this.saving = false;
    this.detail.use(undefined, undefined);
    this.feedback = undefined;
    if (leave) this.observe(this.runtime, undefined);
  }

  private open = (id: string | undefined) => {
    this.id = id;
    this.detail.use(this.runtime, id ? individualDetail(id) : undefined);
    this.closeMove();
    this.wear.reset();
    this.feedback = undefined;
  };

  reveal(id: string, text: string) {
    this.open(id);
    this.feedback = { text, error: false };
  }
  get availableParts() {
    return readyData(this.list.value) ?? [];
  }

  get wornCount() {
    return readyData(this.list.value)?.filter(isWorn).length;
  }

  renderAttention(open: (id: string) => void) {
    const parts = this.availableParts.filter(isWorn);
    return html`${readStatus(this.list.value, "parts", () => this.list.retry())}
      ${
        parts.length
          ? individualList(parts, this.references.printerNames, this.references.modelNames, open, "Worn parts")
          : nothing
      }`;
  }

  openFromAttention(id: string) {
    this.open(id);
  }

  private closeMove() {
    this.draft = undefined;
    this.saving = false;
    this.select(undefined);
  }

  private backToDestinations = () => {
    this.list.retry();
    this.references.refreshPrinters();
    this.select(undefined);
  };

  private select = (destination: Destination | undefined) => {
    this.destination = destination;
    this.focus(this.draft ? "#part-move-title" : "h1");
    this.host.requestUpdate();
  };

  private startMove(detail: IndividualDetail) {
    this.wear.reset();
    this.draft = detail;
    this.feedback = undefined;
    this.backToDestinations();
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

  render(toolbar: TemplateResult, session: Session | null) {
    const read = this.list.value;
    const parts = readyData(read);
    const { printerNames: printers, modelNames: models } = this.references;
    if (!this.id) {
      return html`${heading()}${toolbar}${readStatus(read, "parts", () => this.list.retry())}
        ${parts ? individualList(parts, printers, models, this.open) : nothing}`;
    }
    if (this.draft) return this.renderMove(this.draft, parts ?? [], printers, session);
    const named = parts?.find(({ id }) => id === this.id);
    return this.wear.render() ?? this.renderDetail(named, printers, models, session);
  }

  private renderDetail(
    named: ListedPart | undefined,
    printers: readonly PrinterOption[],
    models: readonly PrinterModel[],
    session: Session | null,
  ) {
    const detail = readyData(this.detail.value);
    const part = detail?.part ?? named;
    const card = detail ? this.cards(detail, printers, models, session) : nothing;
    return html`
      ${heading(part?.details.name ?? "Part details", { label: "Parts & supplies", go: this.back, disabled: false })}
      ${partNotice(this.feedback)}${this.wear.notice()}${readStatus(this.detail.value, "part", () => this.detail.retry())}${card}
    `;
  }

  private cards(
    detail: IndividualDetail,
    printers: readonly PrinterOption[],
    models: readonly PrinterModel[],
    session: Session | null,
  ) {
    const mayEdit = detail.part.place.kind !== "retired" && canMoveFrom(detail, session);
    const editable = mayEdit && !this.wear.saving && fresh(this.detail.value);
    return individualCards(
      detail,
      printers,
      models,
      (actor) => this.references.author(actor, session),
      editable ? () => this.startMove(detail) : undefined,
      editable ? () => this.catalog(detail.part) : undefined,
      mayEdit ? this.wear.actions(detail, !editable) : undefined,
    );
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
        canFit: fresh(this.list.value) && fresh(this.references.printerRead),
        choose: this.select,
      },
      target: this.destination,
      printers,
      saving: this.saving,
      status: html`${readStatus(this.references.printerRead, "printer positions", () => this.references.refreshPrinters())}
        ${readStatus(this.list.value, "parts", () => this.list.retry())}`,
      cancel: () => this.closeMove(),
      back: this.backToDestinations,
      save: (target) => {
        void this.save(draft, target, printers);
      },
    });
  }
}
