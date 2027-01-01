/// <reference path="../../../apps/slicer/web/src/vite-env.d.ts" />
import "@fontsource-variable/figtree";
import "../../../shared/web/appearance-canvas.css";
import "../../../shared/web/tokens.css";
import "../../../shared/web/document.css";
import "../../../shared/web/src/viewport/surface.css";
import { collars } from "../../../apps/slicer/web/src/elements/page/__tests__/print-settings-collars";
import { profileHost } from "../../../apps/slicer/web/src/elements/page/__tests__/profile-host";
import { SlicerPage } from "../../../apps/slicer/web/src/elements/page/page";
import { startAppearance } from "../../../shared/web/src/appearance";
import { ViewportView } from "../../../shared/web/src/viewport/surface";

export async function mount() {
  customElements.define("viewport-view", ViewportView);
  customElements.define("slicer-page", SlicerPage);
  const stop = startAppearance();
  const host = await profileHost(await collars(), {
    remembered: true,
    async placeElement(owner, tag) {
      if (owner !== "host" || tag !== "viewport-view") throw new Error("Unexpected publication");
      return new ViewportView();
    },
  });
  document.body.replaceChildren(host.page);
  return {
    identity: () => host.model.plans.read("plate1")?.selection?.key ?? null,
    reads: host.reads,
    stock: host.stock.row.selection.key,
    fine: host.fine.row.selection.key,
    close() {
      host.close();
      stop();
    },
  };
}
