import { publishedElement, readReleaseManifest } from "../../host/web/src/release-manifest";
import { startAppearance } from "../../shared/web/src/appearance";
import { elementLoader } from "../../shared/web/src/element-loader";
import type * as Runtime from "../../shared/web/src/runtime";
import type { SectionContext, SettingsRoute } from "../../shared/web/src/settings";
import { deviceFixture } from "./settings/device-fixture";
import { browserEngineSettingsFixture } from "./slicer/settings-fixture";
import type {} from "./visits";
import "@fontsource-variable/figtree";
import "../../shared/web/appearance-canvas.css";
import "../../shared/web/tokens.css";
import "../../shared/web/document.css";
import "./host.css";

interface Route {
  owner: string;
  tag?: string;
}

const mount = document.querySelector("main");
const json = document.querySelector("#isolated-route")?.textContent;
if (!mount || !json) throw new Error("The isolated document is missing its app or route declaration");
const route = JSON.parse(json) as Route;
if (!route.tag) throw new Error(`No ${route.owner} publication for ${location.pathname}`);
const manifest = readReleaseManifest(document);
const specifier = "@prism3d/shared/runtime";
const { installRuntime, readAccess }: typeof Runtime = await import(/* @vite-ignore */ specifier);
const load = elementLoader();
// The Supervisor fixture strips this prefix before serving the route document.
const ingressPath = location.pathname.match(/^\/api\/hassio_ingress\/[^/]+(?=\/)/)?.[0] ?? "";
// Some inventory workflows are enabled by installation metadata, but use only
// Filament's own slot projection. No Printers publication or server is supplied.
const peerApis =
  route.owner === "filament" && new URLSearchParams(location.search).get("printers") === "api"
    ? [{ id: "printers", apiBase: "/api/printers/" }]
    : [];
const requestedElement = new URLSearchParams(location.search).get("element");
const contribution =
  (route.owner === "printers" || route.owner === "slicer") && requestedElement === `${route.owner}-settings`
    ? requestedElement
    : undefined;
const runtime = installRuntime(document, {
  ingressPath,
  installed: [{ id: "host", apiBase: "/api/" }, ...manifest.apps, ...peerApis],
  ...(contribution === "slicer-settings" && { browserEngines: browserEngineSettingsFixture }),
  // The fleet collection predates the runtime's directory-shaped API base.
  fetch: (path, init) => fetch(path === `${ingressPath}/api/printers/` ? path.slice(0, -1) : path, init),
  placeElement(owner, tag) {
    const publication = publishedElement(manifest, owner, tag);
    if (!publication) return Promise.reject(new Error(`No built publication for ${tag}`));
    return load(publication);
  },
});

startAppearance();
if (route.tag !== "printers-overlay") {
  const result = await readAccess(ingressPath, new AbortController().signal);
  if (!("access" in result)) throw new Error(`Missing isolated app session: ${result.status}`);
  runtime.setSession({ epoch: 1, ...result });
}
// Mount the owner's contribution directly, without bringing in the Settings app.
const tag = contribution ?? route.tag;
// Leave and open the page again without reloading the document, as a release's shell does.
window.isolatedVisit = {
  async open() {
    const screen = await runtime.place(route.owner, tag);
    prepareScreen(screen, runtime.session);
    mount.replaceChildren(screen);
  },
  leave: () => mount.replaceChildren(),
};
await window.isolatedVisit.open();

function prepareScreen(screen: HTMLElement, session: Runtime.Session | null) {
  const query = new URLSearchParams(location.search);
  if (screen.localName === "automations-page" && query.has("editor")) screen.setAttribute("editor", "");
  if (screen.localName === "printers-settings" || screen.localName === "slicer-settings") {
    if (!session) throw new Error("Missing Settings session");
    const settings: SectionContext = {
      session,
      installed: manifest.apps,
      visible: true,
      ingressPath: "",
      standaloneFilament: false,
      climate: false,
      aiProviders: false,
      invoiceAi: false,
      returnUrl: new URL(location.href),
      reportAvailable: () => {},
      navigate: (href) => location.assign(href),
    };
    Object.assign(screen, { settings });
  }
  if (screen.localName === "printers-workshop" && query.has("prusa")) screen.setAttribute("prusa-return", "");
  if (screen.localName === "printers-timelapses" && query.get("view") === "settings") {
    screen.setAttribute("view", "settings");
  }
  if (screen.localName === "printers-plate-check") {
    screen.setAttribute("printer-id", decodeURIComponent(location.pathname.split("/")[2] ?? ""));
  }
  if (screen.localName === "settings-page") {
    (screen as SettingsRoute).settingsContext = {
      session,
      installed: manifest.apps,
      ingressPath,
      standaloneFilament: query.has("standalone-filament"),
      climate: query.has("climate"),
      notifications: query.has("notifications"),
      capture: query.has("capture"),
      stores: !ingressPath,
      ...(query.has("devices") && { devices: deviceFixture(query) }),
      aiProviders: query.has("ai-providers") || query.has("invoice-ai"),
      invoiceAi: query.has("invoice-ai"),
    };
  }
}
