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
import { fitPanels, plateKeys } from "./panels";
import { type PartControls, platePartControls } from "./part-controls";
import { PlateCommands } from "./plate-commands";
import { PlateViewport } from "./plate-viewport";
import { platesFor } from "./plates";
import { SaveSliceDialog } from "./save-slice-dialog";
import { plateLabel, serverPreviewStatus } from "./server-slice";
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
  }
  connect() {
    this.#small = this.host.ownerDocument.defaultView?.matchMedia("(width <= 1024px)");
    this.#small?.addEventListener("change", this.#responsive);
    this.host.addEventListener("viewport-motion", this.#motion);
    this.host.addEventListener("keydown", this.#viewport.cancelDrag, true);
  }

  disconnect() {
    this.clear();
    this.#viewport.disconnect();
    this.host.removeAttribute("data-moving");
    this.#small?.removeEventListener("change", this.#responsive);
    this.host.removeEventListener("viewport-motion", this.#motion);
    this.host.removeEventListener("keydown", this.#viewport.cancelDrag, true);
  }

  show(runtime: BrowserRuntime, model: OpenModel, ready: Ready) {
    const plates = platesFor(model, ready);
    this.#plates = plates;
    this.#controls = new PlateCommands(this.host, model, plates.select, () => plates.selected?.id);
    const show = (plate: Parameters<typeof plates.select>[0]) => {
      this.#focus = `[data-plate-actions="${plate}"]`;
      plates.select(plate);
    };
    this.#parts = platePartControls(this.host, runtime, model, this.update, show, this.#controls.menus);
    this.#source = model.library?.saved ?? (runtime.apiBase("projects") ? model.deviceFile : undefined);
    plates.update = this.update;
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
    this.#responsive();
  }

  clear() {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#controls?.close();
    this.#controls = undefined;
    this.#parts?.close();
    this.#parts = undefined;
    this.#save.close();
    this.#download.close();
    this.#source = undefined;
    this.#serverPreview = undefined;
    this.#focus = undefined;
    if (!this.#plates) return;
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
    const { placement, copying } = this.#parts ?? {};
    if (workspace && plates)
      this.#viewport.sync(
        runtime,
        workspace,
        plates.preview,
        this.update,
        placement,
        copying?.draft,
        plates.outsideForPreview,
      );
    else {
      this.#viewport.disconnect();
      this.host.removeAttribute("data-moving");
    }
    const focus = this.#focus;
    this.#focus = undefined;
    if (focus) this.host.querySelector<HTMLElement>(focus)?.focus();
  }

  key(event: KeyboardEvent) {
    if (event.target instanceof Element && event.target.closest("dialog[open]")) return;
    const slice = this.#plates?.server;
    if (!slice?.preview && this.#controls?.key(event)) return;
    if (event.key === "Escape" && slice?.screen.status === "confirm") {
      event.preventDefault();
      this.#focus = "[data-start-slice]";
      slice.dismiss();
      return;
    }
    this.#viewport.escape(event);
    plateKeys(this.host, this.#plates, event, slice?.preview ? undefined : this.#parts?.placement);
  }

  #responsive = () => {
    if (!this.#plates) return;
    fitPanels(this.host, this.#plates, this.#small?.matches ?? false);
    this.update();
  };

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
          this.#viewport.render(plates.preview, parts.placement, plates.fit),
          this.#downloadAction(),
          totals,
          controls,
          parts,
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
    const plate = this.#plates?.selected;
    if (!slice.choices.entries.length || plate?.sourceNumber == null) return nothing;
    if (this.#plates?.hasPartEdits)
      return html`<span class="slicer-page-caption" role="status">Server slicing isn’t available for this edited plate yet.</span>`;
    return html`<button type="button" data-action="primary" data-start-slice
      ?disabled=${!slice.choices.selected || slice.busy || this.#plates?.volumePendingOrOutside}
      aria-describedby="slicer-build-volume-status" @click=${() => {
        this.#focus = "[data-confirm-slice]";
        slice.confirm(plate.id);
      }}>Slice</button>`;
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
