import type { BrowserRuntime } from "../../../../shared/web/src/runtime";
import type { SettingsRoute } from "../../../../shared/web/src/settings";
import { appHref } from "../app-path";
import type { Product } from "../frame/frame";
import type { ReleaseApp } from "../release-manifest";

export interface PageHost {
  readonly product: Product;
  readonly runtime: BrowserRuntime;
  readonly apps: readonly ReleaseApp[];
}

type Configure = (page: HTMLElement, host: PageHost, address: URL) => void;

function configureSettings(page: HTMLElement, { product, runtime, apps }: PageHost) {
  // The manifest-selected settings-page publication supplies this property.
  (page as SettingsRoute).settingsContext = {
    session: runtime.session,
    installed: apps,
    ingressPath: appHref("/").slice(0, -1),
    standaloneFilament: product === "filament",
    climate: product !== "projects",
    invoiceAi: product !== "projects",
  };
}

const configurations: Readonly<Record<string, Configure>> = {
  "settings-page": configureSettings,
  "projects-page": (page, { product }) => page.toggleAttribute("standalone", product === "projects"),
  "printers-workshop": (page, _, { searchParams }) => page.toggleAttribute("prusa-return", searchParams.has("prusa")),
  "printers-timelapses": (page, _, { searchParams }) => {
    if (searchParams.get("view") === "settings") page.setAttribute("view", "settings");
  },
  "printers-plate-check": (page, _, { pathname }) => {
    page.setAttribute("printer-id", pathname.split("/").filter(Boolean).at(-1) ?? "");
  },
};

/** Pass the address and release facts a published page declares as inputs. */
export function configurePage(page: HTMLElement, host: PageHost, address: URL) {
  configurations[page.localName]?.(page, host, address);
}
