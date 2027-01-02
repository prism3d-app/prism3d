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

export async function mount(foreign = false, pair = false) {
  customElements.define("viewport-view", ViewportView);
  customElements.define("slicer-page", SlicerPage);
  const stop = startAppearance();
  let load: "ready" | "pending" | "offline" = "ready";
  let cancelled = false;
  const host = await profileHost(await collars(foreign), {
    remembered: true,
    pair,
    async beforeProfiles(signal) {
      if (load === "offline") throw new Error("Profiles unavailable");
      if (load !== "pending") return;
      await new Promise<void>((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            resolve();
          },
          { once: true },
        ),
      );
    },
    async placeElement(owner, tag) {
      if (owner !== "host" || tag !== "viewport-view") throw new Error("Unexpected publication");
      return new ViewportView();
    },
  });
  document.body.replaceChildren(host.page);
  return {
    setLoad(value: typeof load) {
      load = value;
    },
    cancelled: () => cancelled,
    identity: () => host.model.plans.read("plate1")?.selection?.key ?? null,
    async materials() {
      const items = await host.model.items("plate1", 0);
      return {
        edits: host.model.plans.read("plate1")?.edits,
        assignments: items?.map((row) => row.ref && host.model.plans.assigned("plate1", row.ref)),
      };
    },
    scopes: () => ({ ...host.model.plans.process("plate1"), local: host.model.plans.read("plate1")?.overrides?.local }),
    reads: host.reads,
    stock: host.stock.row.selection.key,
    fine: host.fine.row.selection.key,
    close() {
      host.close();
      stop();
    },
  };
}
