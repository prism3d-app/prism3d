import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { StagePartMove } from "../../open/editor-move";
import type { LibraryModel } from "../../open/library";
import type { OpenModel } from "../../open/open-model";
import type { PartRef } from "../../open/part-membership";
import type { Item } from "../../open/worker-side";
import { ArrangeControls } from "./arrange-controls";
import { FillControls } from "./fill-controls";
import { LibraryChoice } from "./library-choice";
import { OrientControls } from "./orient-controls";
import type { PartCopyControls } from "./part-copy-controls";
import { PartDialog } from "./part-dialog-host";
import {
  addPartOptions,
  intakeMessage,
  modelAccept,
  movePartOptions,
  partFileChoice,
  partName,
  partRefusal,
  readingParts,
  reviewAddedPart,
  reviewParts,
} from "./part-dialogs";
import { partLockActions } from "./part-lock-menu";
import { confirmPlateMove, moveRefusal } from "./part-move-dialog";
import type { PlacementControls } from "./placement-controls";
import { RowMenu } from "./row-menu";
import { TurnControls } from "./turn-controls";

type Plate = OpenModel["plates"][number];
interface Move {
  readonly from: Plate;
  readonly part: Item;
  readonly stage: StagePartMove;
}

/** Dialog state only. A staged file or unconfirmed move never changes the document. */
export class PartControls {
  readonly turn: TurnControls;
  readonly orient: OrientControls;
  readonly arrange: ArrangeControls;
  readonly fill: FillControls;
  readonly #dialog: PartDialog;
  readonly #library = new LibraryChoice(partFileChoice);
  #loading: AbortController | undefined;
  #drag: (Move & { readonly opener: HTMLElement | null }) | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly runtime: BrowserRuntime,
    private readonly model: OpenModel,
    private readonly showDestination: (plate: EditorPlateId) => void = () => {},
    readonly placement?: PlacementControls,
    readonly copying?: PartCopyControls,
    private readonly menus = new RowMenu(),
    update: () => void = () => {},
  ) {
    this.#dialog = new PartDialog(host, this.close);
    this.turn = new TurnControls(host, model.parts.placement, placement);
    this.orient = new OrientControls(host, model.parts.placement, placement, update);
    this.arrange = new ArrangeControls(host, model, placement, update, showDestination);
    this.fill = new FillControls(host, model.parts.placement, placement, update);
  }
  close = () => {
    this.menus.close();
    this.#drag = undefined;
    this.#loading?.abort();
    this.#loading = undefined;
    this.#library.clear();
    this.copying?.clear();
    this.#dialog.close();
    this.turn.close();
    this.orient.close();
  };
  add(plate: Plate | undefined) {
    return plate && this.model.parts.accepts(plate.id)
      ? html`<button type="button" class="chip" aria-label="Add part" @click=${(event: Event) => this.#add(plate, event)}>+ Part</button>`
      : nothing;
  }

  #add(plate: Plate, event: Event) {
    const choose = this.runtime.apiBase("projects") ? () => this.#chooseLibrary(plate) : undefined;
    const device = () => this.#dialog.element.querySelector("input")?.click();
    this.#dialog.show(
      "Add part",
      html`${addPartOptions(plate, device, choose, this.close)}
      <input hidden type="file" aria-label="Part file" accept=${modelAccept}
        @change=${({ currentTarget }: Event) => {
          const file = currentTarget instanceof HTMLInputElement ? currentTarget.files?.[0] : undefined;
          if (file) void this.#read(plate, file);
        }}>`,
      event,
    );
  }

  #chooseLibrary(plate: Plate) {
    const draw = () =>
      this.#dialog.show(
        "Add from Library",
        this.#library.render(
          this.close,
          () => this.#chooseLibrary(plate),
          (event) => {
            const saved = this.#library.chosen(event, this.runtime);
            if (saved) this.#readLibrary(plate, saved);
          },
        ),
      );
    void this.#library.show(this.runtime, draw);
  }

  #readLibrary(plate: Plate, saved: SavedRevision) {
    this.#library.clear();
    void this.#read(plate, { saved, runtime: this.runtime, session: this.runtime.session });
  }

  async #read(plate: Plate, source: File | LibraryModel) {
    if (this.#loading) return;
    const load = new AbortController();
    this.#loading = load;
    const name = source instanceof File ? source.name : source.saved.fileName;
    this.#dialog.show("Reading parts", readingParts(name, this.close));
    const staged = await this.model.parts
      .stage(plate.id, source, load.signal)
      .catch(() => ({ status: "failed" }) as const);
    if (load.signal.aborted) return;
    if (!("accept" in staged) || !staged.accept) return this.#refused(staged.status);
    const accept = () => (staged.accept() ? this.close() : this.#refused("unplaced"));
    if (!staged.warnings.length) return accept();
    this.#dialog.show("Review imported parts", reviewParts(name, staged, accept, this.close));
  }

  #refused(status: string) {
    this.#dialog.show("Parts not added", partRefusal("Parts not added", intakeMessage(status), this.close));
  }

  review(part: Item, source: number) {
    const warnings = this.model.parts.sources.warnings(source);
    return (
      warnings &&
      ((event: Event) => this.#dialog.show("Unreadable items", reviewAddedPart(part, warnings, this.close), event))
    );
  }
  tools(plate: Plate | undefined, readOnly = false) {
    if (!plate) return;
    const copy = this.copying?.button(this.placement, plate, this.#dialog, this.close, () => this.#afterEdit(plate));
    const arrange = this.arrange.button(plate, readOnly);
    return this.placement?.tools(html`${this.turn.button(plate.id)}${this.orient.button(plate.id)}${arrange}${copy}`);
  }
  row(plate: Plate, part: Item, ref: PartRef) {
    return this.menus.render(`Actions for ${partName(part)}`, undefined, () => this.#actions(plate, part, ref));
  }
  dragStart(plate: Plate, part: Item, event: DragEvent) {
    if (!event.dataTransfer) return;
    const move = this.#beginMove(plate, part);
    if (!move) return;
    const row = event.currentTarget;
    this.#drag = { ...move, opener: row instanceof HTMLElement ? row.querySelector("[data-part-actions]") : null };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-prism3d-part", "move");
  }

  dragEnd = () => {
    this.#drag = undefined;
  };

  #dropTarget(to: EditorPlateId) {
    return this.#drag && this.#drag.from.id !== to && this.model.parts.accepts(to) ? this.#drag : undefined;
  }

  #afterEdit(plate: Plate) {
    this.close();
    this.host.querySelector<HTMLElement>(`[data-plate-actions="${plate.id}"]`)?.focus();
  }

  dragOver(to: EditorPlateId, event: DragEvent) {
    if (!this.#dropTarget(to) || !event.dataTransfer) return;
    event.dataTransfer.dropEffect = "move";
    event.preventDefault();
  }

  drop(to: EditorPlateId, event: DragEvent) {
    const drag = this.#dropTarget(to);
    if (!drag) return;
    this.dragEnd();
    event.preventDefault();
    this.#move(drag, to, drag.opener);
  }

  #beginMove(from: Plate, part: Item): Move | undefined {
    const stage = part.ref && this.model.parts.beginMove(from.id, part.ref);
    return stage && { from, part, stage };
  }

  #move(move: Move, to: EditorPlateId | null, opener?: HTMLElement | null) {
    if (opener) this.#dialog.opener = opener;
    const staged = move.stage(to);
    const refuse = () => this.#dialog.show("Part not moved", moveRefusal(this.close));
    if (!staged) return refuse();
    const apply = () => {
      const destination = staged.apply();
      if (!destination) return refuse();
      if (staged.confirmation) {
        this.close();
        this.showDestination(destination);
      } else this.#afterEdit(move.from);
    };
    if (!staged.confirmation) return apply();
    const target = this.model.plates.find(({ id }) => id === to);
    const confirm = confirmPlateMove(staged.confirmation, move.part, move.from, target, apply, this.close);
    this.#dialog.show(confirm.title, confirm.content);
  }

  #actions(plate: Plate, part: Item, ref: PartRef) {
    const move = this.#beginMove(plate, part);
    const destinations = this.model.plates.filter(({ id }) => id !== plate.id && this.model.parts.accepts(id));
    const choose = (opener: HTMLElement) => {
      if (!move) return;
      this.#dialog.opener = opener;
      this.#dialog.show(
        "Move to another plate",
        movePartOptions(part, plate, destinations, (to) => this.#move(move, to), this.close),
      );
    };
    const remove = () => {
      this.model.parts.edit({ type: "remove-part", from: plate.id, part: ref });
      this.#afterEdit(plate);
    };
    const session = this.copying && this.placement?.copy(plate.id, ref);
    return [
      session &&
        this.menus.item("Copy…", (opener) => {
          this.#dialog.opener = opener;
          this.copying?.open(session, plate.items, this.#dialog, this.close, () => this.#afterEdit(plate));
        }),
      this.menus.item("Move to another plate…", move && (destinations.length || plate.locked) ? choose : undefined),
      this.menus.item(
        "Reduce supports",
        this.placement?.target(plate.id, ref) && ((opener) => this.turn.open(plate.id, opener, ref)),
      ),
      this.orient.item(this.menus, plate.id, ref),
      ...partLockActions(this.menus, this.model.parts, plate.id, this.placement?.rowSelection(plate.id, ref) ?? [ref]),
      this.menus.item("Remove part", remove, true),
    ];
  }
}
