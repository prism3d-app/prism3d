import type { EditorPlateId } from "../../open/editor-document";
import type { CopySource } from "../../open/model-copy";
import type { FillDraft } from "../../open/model-fill";
import type { ModelPlacement } from "../../open/model-placement";
import { referenceVolume, type ValidationVolume } from "../../physical-target/reference-volume";
import { type FillView, fillPanel } from "./fill-panel";
import type { PlacementControls } from "./placement-controls";

type Plate = {
  readonly id: EditorPlateId;
  readonly number: number;
  readonly name: string | null;
  readonly items: number;
};
type Context = { readonly plate: Plate; readonly opener: HTMLElement; readonly selected: readonly CopySource[] };
type Pending = {
  readonly context: Context;
  readonly view: FillView;
  readonly current?: () => boolean;
};

const unavailable = (title: string, detail: string): FillView => ({ kind: "notice", title, detail });
const geometry = () =>
  unavailable(
    "Can’t check the part geometry",
    "No preview. The footprint is unavailable. Reopen or reimport the part, then try again. No copies have been added.",
  );
const changed = () => unavailable("Fill preview expired", "The plate or selection changed. No copies have been added.");

type Target = NonNullable<ReturnType<PlacementControls["target"]>>;

function sameTarget(current: Target | undefined, expected: Target) {
  return (
    current?.scene === expected.scene &&
    current.keys.size === expected.keys.size &&
    [...expected.keys].every((key) => current.keys.has(key))
  );
}

function checkedReference(reference: ValidationVolume | undefined): reference is ValidationVolume {
  if (!reference) return false;
  const { outlineMm, heightMm } = reference.volume;
  return outlineMm.length >= 3 && heightMm > 0 && outlineMm.every((point) => point.every(Number.isFinite));
}

export class FillControls {
  #pending: Pending | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly model: ModelPlacement,
    private readonly placement: PlacementControls | undefined,
    private readonly update: () => void,
    private readonly reference: ValidationVolume | undefined = referenceVolume,
  ) {}

  get draft() {
    const pending = this.#pending;
    return pending?.view.kind === "preview" && pending.current?.() ? pending.view.draft : undefined;
  }

  clear() {
    this.#pending = undefined;
  }

  close = () => {
    const opener = this.#pending?.context.opener;
    this.clear();
    this.update();
    opener?.focus();
  };

  escape(event: KeyboardEvent) {
    if (!this.#pending || event.key !== "Escape" || event.defaultPrevented) return false;
    event.preventDefault();
    this.close();
    return true;
  }

  notice(plate: Plate | undefined) {
    const pending = this.#pending;
    if (!plate || pending?.context.plate.id !== plate.id) return;
    const view = pending.current?.() === false ? changed() : pending.view;
    return fillPanel(view, plate, pending.context.selected, this.close, this.#apply);
  }

  open(plate: Plate, opener: HTMLElement) {
    const context: Context = { plate, opener, selected: [] };
    const target = this.placement?.target(plate.id, undefined, false);
    if (!target) return this.#show(context, geometry());
    if (!target.keys.size)
      return this.#show(
        context,
        unavailable("Select parts to fill the bed", "Select the parts you want to copy on this plate."),
      );
    const reference = this.reference;
    if (!checkedReference(reference))
      return this.#show(context, {
        kind: "notice",
        title: "Reference bed unavailable",
        withoutReference: true,
        detail: "No preview. A viewport grid or an unknown printer is not a substitute. No copies have been added.",
      });
    const session = this.model.fill(plate.id, target.scene, target.keys, reference.volume);
    if (!session) return this.#show(context, geometry());
    if (session.status !== "ready") return this.#locked(context, session.status === "plate-locked");
    const expected = { ...target, keys: new Set(target.keys) };
    const current = () => session.current() && sameTarget(this.placement?.target(plate.id, undefined, false), expected);
    const working = this.#show({ ...context, selected: session.selected }, { kind: "working" }, current);
    void session.run().then(
      (draft) => this.#finish(working, session.locked, draft),
      () => this.#finish(working, session.locked),
    );
    return undefined;
  }

  #locked(context: Context, plate: boolean) {
    return this.#show(
      context,
      unavailable(
        "Cannot fill the bed",
        plate
          ? "This plate is locked for automatic changes."
          : "The selected parts are locked. Select unlocked parts to copy.",
      ),
    );
  }

  #finish(working: Pending, locked: readonly CopySource[], draft?: FillDraft) {
    if (this.#pending !== working) return;
    const view: FillView = draft?.count
      ? { kind: "preview", draft, selected: working.context.selected, locked }
      : noPreview(draft);
    this.#show(working.context, view, working.current);
  }

  #apply = () => {
    if (this.draft?.apply()) return this.close();
    const context = this.#pending?.context;
    if (context) this.#show(context, changed());
  };

  #show(context: Context, view: FillView, current?: () => boolean): Pending {
    const pending = { context, view, ...(current && { current }) };
    this.#pending = pending;
    this.update();
    queueMicrotask(() => {
      if (this.#pending === pending) this.host.querySelector<HTMLElement>("#slicer-fill-title")?.focus();
    });
    return pending;
  }
}

function noPreview(draft: FillDraft | undefined) {
  if (!draft) return geometry();
  if (draft.limited)
    return unavailable(
      "Search ended before finding room",
      "0 verified copies. The placement or draw limit was reached. More room may exist.",
    );
  return unavailable(
    "No room for another copy",
    "0 proposed copies. The placement check found no room with the required clearance on this reference bed.",
  );
}
