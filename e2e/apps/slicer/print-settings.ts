/// <reference path="../../../apps/slicer/web/src/vite-env.d.ts" />
import "@fontsource-variable/figtree";
import "../../../shared/web/appearance-canvas.css";
import "../../../shared/web/tokens.css";
import "../../../shared/web/document.css";
import "../../../shared/web/src/viewport/surface.css";
import { openPrintModel } from "../../../apps/slicer/web/src/elements/page/__tests__/print-settings-engine";
import { SlicerPage } from "../../../apps/slicer/web/src/elements/page/page";
import { startAppearance } from "../../../shared/web/src/appearance";
import { ViewportView } from "../../../shared/web/src/viewport/surface";

export async function mount(name: string, bytes: readonly number[]) {
  customElements.define("viewport-view", ViewportView);
  customElements.define("slicer-page", SlicerPage);
  const stopAppearance = startAppearance();
  const file = new File([new Uint8Array(bytes)], name, { type: "model/stl" });
  const host = await openPrintModel(name, file, {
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
    close() {
      page.remove();
      host.close();
      stopAppearance();
    },
  };
}
