import { html, svg } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { ModelPlacement } from "../../open/model-placement";
import type { PartRef } from "../../open/part-membership";
import { partKey } from "../../open/part-placements";
import { PartDialog } from "./part-dialog-host";
import type { PlacementControls } from "./placement-controls";
import { overflowOpener } from "./placement-overflow";
import type { RowMenu } from "./row-menu";

const refusal = "Cannot orient automatically";
type Session = Extract<ReturnType<ModelPlacement["orient"]>, { status: "ready" }>;
type Run = NonNullable<Awaited<ReturnType<Session["run"]>>>;
export type OrientStatus = {
  readonly code: "oriented" | "unchanged" | "unverified" | "stale" | "unavailable";
  readonly text: string;
  readonly plate: EditorPlateId;
};

function countPhrase(count: number, singular: string, plural: string) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function mixedSentence(moved: number, unchanged: number, unverified: number, locked: number) {
  const parts = [
    moved ? countPhrase(moved, "part was oriented", "parts were oriented") : "",
    unchanged ? countPhrase(unchanged, "part kept its orientation", "parts kept their orientation") : "",
    unverified ? countPhrase(unverified, "part could not be checked", "parts could not be checked") : "",
    locked ? countPhrase(locked, "locked part was left unchanged", "locked parts were left unchanged") : "",
  ].filter(Boolean);
  const text = parts.join(". ");
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

function sentence(code: OrientStatus["code"], plural: boolean) {
  switch (code) {
    case "oriented":
      return plural ? "The parts were oriented." : "The part was oriented.";
    case "unchanged":
      return plural
        ? "The parts kept their orientation because no better one was found."
        : "The part kept its orientation because no better one was found.";
    case "unverified":
      return "The orientation could not be checked. Nothing was changed.";
    case "stale":
      return "The plate changed before it could be oriented. Nothing was changed.";
    case "unavailable":
      return "Select a part to orient.";
    default: {
      const unreachable: never = code;
      return unreachable;
    }
  }
}

function outcome({ moved, unchanged, unverified }: Run, locked: number): Omit<OrientStatus, "plate"> {
  const code = moved ? "oriented" : unchanged ? "unchanged" : "unverified";
  const mixed = [moved, unchanged, unverified, locked].filter((count) => count > 0).length > 1;
  const text = mixed
    ? mixedSentence(moved, unchanged, unverified, locked)
    : sentence(code, (moved || unchanged || unverified) > 1);
  return { code, text };
}

/** Applies a plate orientation immediately. Locked work reuses the Reduce supports refusal. */
export class OrientControls {
  readonly #dialog: PartDialog;
  #busy: object | undefined;
  #status: (OrientStatus & { readonly revision: number }) | undefined;

  constructor(
    private readonly host: HTMLElement,
    private readonly model: ModelPlacement,
    private readonly placement: PlacementControls | undefined,
    private readonly update: () => void,
  ) {
    this.#dialog = new PartDialog(host, this.close);
  }

  get status() {
    const status = this.#status;
    if (!status) return undefined;
    if (this.model.geometryRevision(status.plate) !== status.revision) this.#status = undefined;
    return this.#status;
  }

  close = () => {
    if (this.#dialog.element.open) this.#dialog.close();
  };

  button = (plate: EditorPlateId) => html`
    <button type="button" class="chip slicer-page-placement-toggle" aria-keyshortcuts="O" data-auto-orient
      data-key-label="O"
      @click=${(event: Event) => {
        const opener = event.currentTarget;
        if (opener instanceof HTMLElement) this.open(plate, overflowOpener(opener));
      }}>
      ${svg`<svg class="slicer-page-tool-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"
        fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M12 3v3M12 18v3M3 12h3M18 12h3M6 6l2 2M16 16l2 2M18 6l-2 2M8 16l-2 2"></path></svg>`}
      <span>Auto Orient</span></button>`;

  item(menus: RowMenu, plate: EditorPlateId, part: PartRef) {
    return menus.item(
      "Auto Orient",
      this.placement?.target(plate, part) && ((opener) => this.open(plate, opener, part)),
      false,
      "O",
    );
  }

  open(plate: EditorPlateId, opener: HTMLElement, part?: PartRef) {
    if (this.#busy) return;
    this.#dialog.opener = opener;
    const target = this.placement?.target(plate, part);
    const session = target && this.model.orient(plate, target.scene, target.keys);
    if (!session) return this.#finish(plate, { code: "unavailable", text: sentence("unavailable", false) });
    if (session.status !== "ready") return this.#locked(plate, session.status === "plate-locked", part);
    void this.#run(plate, session);
  }

  async #run(plate: EditorPlateId, session: Session) {
    const token = {};
    this.#busy = token;
    const result = await session.run().catch(() => undefined);
    if (this.#busy !== token) return;
    this.#busy = undefined;
    // A successful edit advances the geometry revision, so current() is false afterwards.
    if (result) this.#finish(plate, outcome(result, session.locked));
    else {
      const code = session.current() ? "unverified" : "stale";
      this.#finish(plate, { code, text: sentence(code, false) });
    }
  }

  #finish(plate: EditorPlateId, status: Omit<OrientStatus, "plate">) {
    this.#status = { ...status, plate, revision: this.model.geometryRevision(plate) };
    this.update();
  }

  #locked(plate: EditorPlateId, plateLocked: boolean, part?: PartRef) {
    this.#status = undefined;
    const rotate = () => {
      this.close();
      const target = this.placement?.target(plate, part);
      const index = part && target?.scene.occurrences.find((row) => partKey(row.part) === partKey(part))?.start;
      if (index !== undefined) this.placement?.pick(target?.scene.bodies[index]?.id, false);
      const button = this.host.querySelector<HTMLButtonElement>('[data-placement-tool="rotate"]');
      button?.click();
      button?.focus();
    };
    this.#dialog.show(
      refusal,
      html`
      <h2 class="slicer-page-name">${refusal}</h2>
      <p class="slicer-page-caption" role="status" data-orient-lock=${plateLocked ? "plate" : "part"}>
        ${plateLocked ? "This plate is locked" : "The selected parts are locked"} for automatic changes.
        Unlock ${plateLocked ? "it" : "them"} or rotate by hand.</p>
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="primary" @click=${rotate}>Rotate by hand</button>
        <button type="button" data-action="secondary" @click=${this.close} autofocus>Back</button>
      </div>`,
    );
    this.update();
  }
}
