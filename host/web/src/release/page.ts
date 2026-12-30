import { filamentBrand, workshopBrand, workspaceBrand } from "../../../../shared/web/src/product-brand";
import type { BrowserRuntime } from "../../../../shared/web/src/runtime";
import type { SettingsRoute } from "../../../../shared/web/src/settings";
import { appHref } from "../app-path";
import type { Product } from "../frame/frame";
import type { ReleaseApp } from "../release-manifest";
import type { ReleaseRoute } from "./routes";

export interface PageHost {
  readonly product: Product;
  readonly runtime: BrowserRuntime;
  readonly apps: readonly ReleaseApp[];
}

type Configure = (page: HTMLElement, host: PageHost, address: URL) => void;

type PausablePage = HTMLElement & { active: boolean };

export function pausable(page: HTMLElement | undefined): page is PausablePage {
  return page !== undefined && "active" in page;
}

function configureSettings(page: HTMLElement, { product, runtime, apps }: PageHost) {
  // The manifest-selected settings-page publication supplies this property.
  (page as SettingsRoute).settingsContext = {
    session: runtime.session,
    installed: apps,
    ingressPath: appHref("/").slice(0, -1),
    standaloneFilament: product === "filament",
    notifications: product !== "projects",
    stores: product !== "projects" && appHref("/") === "/",
    climate: product !== "projects",
    aiProviders: product !== "projects" || apps.some(({ id }) => id === "cad"),
    invoiceAi: product !== "projects",
  };
}

const productNames = { prism3d: workshopBrand, filament: filamentBrand, projects: workspaceBrand } satisfies Record<
  Product,
  string
>;

const configurations: Readonly<Record<string, Configure>> = {
  "settings-page": configureSettings,
  "projects-page": (page, { product }) => page.toggleAttribute("standalone", product === "projects"),
  "cad-page": (page, { product }) => page.setAttribute("product", productNames[product]),
  "slicer-page": (page) => page.setAttribute("kernel-base", appHref("/projects/assets/apps/cad/assets/")),
  "printers-workshop": (page, _, { searchParams }) => page.toggleAttribute("prusa-return", searchParams.has("prusa")),
  "printers-timelapses": (page, _, { searchParams }) => {
    if (searchParams.get("view") === "settings") page.setAttribute("view", "settings");
  },
  "printers-plate-check": (page, _, { pathname }) => {
    page.setAttribute("printer-id", pathname.split("/").filter(Boolean).at(-1) ?? "");
  },
};

/** Standalone Filament's own pages carry the product's name alone. */
export function pageTitle({ owner, label }: ReleaseRoute, product: Product) {
  const name = productNames[product];
  return owner === "filament" && product === "filament" ? name : `${label} · ${name}`;
}

/** Focusable only for the move. Otherwise a click on the page's background would take focus too. */
export function takeFocus(main: HTMLElement) {
  main.tabIndex = -1;
  main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true });
  main.focus({ preventScroll: true });
}

const addressFollowers = new Set(["filament-inventory", "projects-page", "production-uploads", "settings-page"]);

/** These pages handle Back and Forward within their own section. */
export const followsAddress = (tag: string | undefined) => tag !== undefined && addressFollowers.has(tag);

export const pageAddress = () => location.pathname + location.search;

export function staysOnPage(
  opened: { route: ReleaseRoute | undefined; address: string } | undefined,
  route: ReleaseRoute | undefined,
) {
  return (
    opened?.route?.tag === route?.tag &&
    opened?.route?.destination === route?.destination &&
    (opened?.address === pageAddress() || followsAddress(route?.tag))
  );
}

/** Pass the address and release facts a published page declares as inputs. */
export function configurePage(page: HTMLElement, host: PageHost, address: URL) {
  configurations[page.localName]?.(page, host, address);
}
