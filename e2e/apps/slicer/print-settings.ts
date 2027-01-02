/// <reference path="../../../apps/slicer/web/src/vite-env.d.ts" />
import "@fontsource-variable/figtree";
import "../../../shared/web/appearance-canvas.css";
import "../../../shared/web/tokens.css";
import "../../../shared/web/document.css";
import "../../../shared/web/src/viewport/surface.css";
import { collars } from "../../../apps/slicer/web/src/elements/page/__tests__/print-settings-collars";
import { openPrintModel } from "../../../apps/slicer/web/src/elements/page/__tests__/print-settings-engine";
import { SlicerPage } from "../../../apps/slicer/web/src/elements/page/page";
import { startAppearance } from "../../../shared/web/src/appearance";
import { ViewportView } from "../../../shared/web/src/viewport/surface";

type Model =
  "collars" | { readonly name: string; readonly stl: readonly number[] } | { readonly saved: readonly number[] };

async function input(model: Model) {
  if (model === "collars") return new File([await collars()], "Collars.3mf", { type: "model/3mf" });
  if ("saved" in model) return new File([new Uint8Array(model.saved)], "Saved.3mf", { type: "model/3mf" });
  return new File([new Uint8Array(model.stl)], model.name, { type: "model/stl" });
}

export async function mount(model: Model) {
  customElements.define("viewport-view", ViewportView);
  customElements.define("slicer-page", SlicerPage);
  const stopAppearance = startAppearance();
  const file = await input(model);
  const host = await openPrintModel(file.name, file, {
    restore: model !== "collars" && "saved" in model,
    async placeElement(owner, tag) {
      if (owner !== "host" || tag !== "viewport-view") throw new Error(`Unexpected publication ${tag}`);
      return new ViewportView();
    },
  });
  const page = new SlicerPage([host.bindings]);
  page.runtime = host.runtime;
  document.body.replaceChildren(page);
  await page.updateComplete;
  return {
    ready: host.ready,
    unchanged: host.unchanged,
    state: host.state,
    slice: host.slice,
    async save() {
      const file = await host.save();
      return Array.from(new Uint8Array(await file.arrayBuffer()));
    },
    close() {
      page.remove();
      host.close();
      stopAppearance();
    },
  };
}
