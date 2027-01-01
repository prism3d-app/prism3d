import type { SavedRevision } from "@prism3d/shared/library";
import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";
import type { Ready } from "../../open/worker-side";
import { RESULT_GROUP_LIMIT } from "../../server/api";
import { serverSliceFor } from "../../server/open-slice";
import type { CompletedSlice } from "../../server/results";
import type { ServerSlice } from "../../server/slice";
import type { Toolpath } from "../../toolpath/format";
import { DownloadSliceDialog } from "./download-slice-dialog";
import { HardwareControls } from "./hardware-controls";
import { panelOwnsKey, plateKeys } from "./panels";
import type { PartControls } from "./part-controls";
import { PlateCommands } from "./plate-commands";
import { platePartControls } from "./plate-part-controls";
import { PlateViewport } from "./plate-viewport";
import { platesFor } from "./plates";
import type { ProcessCatalog } from "./process-fields";
import { SaveSliceDialog } from "./save-slice-dialog";
import { plateLabel, serverPreviewStatus, startSliceButton } from "./server-slice";
import { slicedPlateTotals, sliceEstimates } from "./slice-estimates";
import { ToolpathPreview } from "./toolpath-preview";
import "./save-slice.css";

export class PlateEditor {
  #plates: ReturnType<typeof platesFor> | undefined;
  #controls: PlateCommands | undefined;
  #parts: PartControls | undefined;
  #unsubscribe: (() => void) | undefined;
  #serverPreview:
    | { readonly path: Toolpath; readonly target: CompletedSlice; readonly view: ToolpathPreview }
    | undefined;
  #focus: string | undefined;
  #small: MediaQueryList | undefined;
  #source: SavedRevision | File | undefined;
  readonly #viewport = new PlateViewport();
  readonly #save: SaveSliceDialog;
  readonly #download: DownloadSliceDialog;
  readonly #hardware: HardwareControls;
  constructor(
    private readonly host: HTMLElement,
    private readonly update: () => void,
  ) {
    this.#save = new SaveSliceDialog(
      host,
      ({ editorPlate, number }) =>
        this.#plates?.downloadContext.plates.find(({ id }) => id === editorPlate)?.number ?? number,
    );
    this.#download = new DownloadSliceDialog(host, () => this.#plates?.downloadContext);
    this.#hardware = new HardwareControls(host);
  }
  connect() {
    this.#small = this.host.ownerDocument.defaultView?.matchMedia("(width <= 1024px)");
    this.#small?.addEventListener("change", this.update);
    this.host.addEventListener("viewport-motion", this.#motion);
    this.host.addEventListener("keydown", this.#viewport.cancelDrag, true);
  }

  disconnect() {
    this.clear();
    this.#viewport.disconnect();
    this.host.removeAttribute("data-moving");
    this.#small?.removeEventListener("change", this.update);
    this.host.removeEventListener("viewport-motion", this.#motion);
    this.host.removeEventListener("keydown", this.#viewport.cancelDrag, true);
  }

  show(runtime: BrowserRuntime, model: OpenModel, ready: Ready, catalogs: readonly ProcessCatalog[]) {
    const plates = platesFor(model, ready);
    this.#plates = plates;
    this.#controls = new PlateCommands(this.host, runtime, model, plates.select, () => plates.selected?.id);
    const show = (plate: Parameters<typeof plates.select>[0]) => {
      this.#focus = plates.panels.left === "plates" ? `[data-plate-actions="${plate}"]` : ".slicer-page-active-plate";
      plates.select(plate);
    };
    this.#parts = platePartControls(this.host, runtime, model, this.update, show, this.#controls.menus);
    this.#source = model.library?.saved ?? (runtime.apiBase("projects") ? model.deviceFile : undefined);
    plates.update = this.update;
    plates.attachSettings(this.host, runtime, catalogs);
    this.#unsubscribe = model.subscribe(() => {
      plates.sync();
      this.#download.sync();
    });
    plates.sync();
    if (runtime.apiBase("slicer")) {
      plates.server = serverSliceFor(runtime, model);
      plates.server.selectPlate(plates.selected?.id);
      plates.server.attach(this.#serverChanged);
    }
    this.update();
  }

  clear() {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#controls?.close();
    this.#controls = undefined;
    this.#parts?.arrange.clear();
    this.#parts?.fill.clear();
    this.#parts?.close();
    this.#parts = undefined;
    this.#save.close();
    this.#download.close();
    this.#hardware.clear();
    this.#source = undefined;
    this.#serverPreview = undefined;
    this.#focus = undefined;
    if (!this.#plates) return;
    this.#plates.clearPanels();
    this.#plates.update = undefined;
    this.#plates.server?.detach();
    this.#plates.server = undefined;
    this.#plates = undefined;
  }

  get preview() {
    return this.#serverPreview?.view;
  }
  updated(runtime: BrowserRuntime) {
    this.#controls?.updated();
    const workspace = this.host.querySelector<HTMLElement>(".slicer-page-workspace");
    const plates = this.#plates;
    const { placement, copying, fill } = this.#parts ?? {};
    if (workspace && plates) {
      plates.updated(this.host);
      const { preview, decoration } = plates;
      const draft = copying?.draft ?? fill?.draft;
      this.#viewport.sync(runtime, workspace, preview, this.update, placement, draft, decoration);
    } else {
      this.#viewport.disconnect();
      this.host.removeAttribute("data-moving");
    }
    const focus = this.#focus;
    this.#focus = undefined;
    if (focus) this.host.querySelector<HTMLElement>(focus)?.focus();
  }
  key(event: KeyboardEvent) {
    if (panelOwnsKey(event, this.#parts?.fill)) return;
    const slice = this.#plates?.server;
    if (!slice?.preview && this.#controls?.key(event)) return;
    if (event.key === "Escape" && slice?.screen.status === "confirm") {
      event.preventDefault();
      this.#focus = "[data-start-slice]";
      slice.dismiss();
      return;
    }
    if (slice?.preview || this.#plates?.panels.escape(event)) return;
    this.#viewport.escape(event);
    plateKeys(this.host, this.#plates, event, this.#parts?.placement);
  }

  #motion = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail !== "boolean") return;
    const typing = this.host.ownerDocument.activeElement?.closest("input,textarea,select,[contenteditable]");
    this.host.toggleAttribute("data-moving", event.detail && !typing);
  };

  #serverChanged = () => {
    const plates = this.#plates;
    const slice = plates?.server;
    plates?.syncVolume();
    this.#save.keepOnly(slice?.selectedResult, slice?.completed());
    this.#download.sync();
    if (this.host.ownerDocument.activeElement?.hasAttribute("data-dismiss-slice")) {
      this.#focus = "[data-start-slice]";
    }
    const preview = slice?.preview;
    const target = slice?.selectedResult;
    if (preview?.status === "opening") this.#focus = "[data-close-slice-preview]";
    if (preview?.status === "toolpath" && target) {
      this.#setPreview(preview.path, target);
    } else this.#serverPreview = undefined;
    this.update();
  };

  #setPreview(path: Toolpath, target: CompletedSlice) {
    if (this.#serverPreview?.path === path && this.#serverPreview.target === target) return;
    const name = this.#plates?.downloadContext.plates.find(({ id }) => id === target.editorPlate)?.name;
    const label = plateLabel(this.#plates?.selected?.number ?? target.number);
    const details = sliceEstimates(target, name ? `${label} · ${name}` : label);
    this.#serverPreview = {
      path,
      target,
      view: new ToolpathPreview(path, { details, showPlates: !this.#small?.matches }),
    };
  }
  render() {
    const plates = this.#plates;
    const controls = this.#controls;
    const parts = this.#parts;
    parts?.placement?.sync(plates?.selected?.id, plates?.preview);
    const slice = plates?.server;
    const totals = plates && slice ? slicedPlateTotals(slice.completed(), plates.downloadContext.plates) : nothing;
    if (slice?.preview) {
      return (
        this.preview?.render(this.update, totals, this.#small?.matches) ??
        html`<div class="slicer-page-server-preview">${serverPreviewStatus(slice)}</div>`
      );
    }
    return plates && controls && parts
      ? plates.render(
          this.#viewport.render(plates.preview, parts.placement, plates.volume.fit, plates.buildPlate),
          this.#downloadAction(),
          totals,
          controls,
          parts,
          this.#hardware,
        )
      : nothing;
  }
  actions() {
    const slice = this.#plates?.server;
    const save = slice ? this.#saveAction(slice) : nothing;
    if (slice?.preview) {
      const close = () => {
        this.#focus = "[data-preview-slice]";
        slice.closePreview();
      };
      return html`<button type="button" data-action="secondary" data-close-slice-preview
        @click=${close}>Back to plate</button>${save}${this.#downloadAction()}`;
    }
    return html`${this.#controls?.documentActions() ?? nothing}${save}${slice ? this.#sliceAction(slice) : nothing}`;
  }
  #sliceAction(slice: ServerSlice) {
    return startSliceButton(slice, this.#plates, () => {
      if (this.#plates?.panels.height === "full") this.#plates.panels.returnToModel();
      this.#focus = "[data-confirm-slice]";
    });
  }

  #saveAction(slice: ServerSlice) {
    const source = this.#source;
    const target = slice.selectedResult;
    return source && target
      ? html`<button type="button" data-action="secondary"
          @click=${(event: Event) => {
            const current = slice.selectedResult;
            if (!current) return;
            const all = slice.completed();
            this.#save.open(source, slice, current, event, all.length <= RESULT_GROUP_LIMIT ? all : [current]);
          }}>${source instanceof File ? "Save to Library…" : "Save sliced file"}</button>`
      : nothing;
  }

  #downloadAction() {
    const plates = this.#plates;
    return plates?.server ? this.#download.action(plates.server) : nothing;
  }
}
