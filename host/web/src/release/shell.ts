import { followedLink } from "../../../../shared/web/src/links";
import type { Access, BrowserRuntime } from "../../../../shared/web/src/runtime";
import { appHref, appPath, isIngress } from "../app-path";
import { Prism3dFrame, type Product } from "../frame/frame";
import { type FailureStatus, trackAccess } from "../release-access";
import { readReleaseManifest } from "../release-manifest";
import { showAccessFailure } from "./access-failure";
import { placePublished, releaseRuntime } from "./document";
import { configurePage, followsAddress, pageTitle, takeFocus } from "./page";
import { opensHere, type ReleaseRoute, releaseRoute, requiresProfile } from "./routes";
import { ScrollMemory } from "./scroll-memory";
import { UnsavedChanges, withinPage } from "./unsaved-changes";

type PausablePage = HTMLElement & { active: boolean };

function pausable(page: HTMLElement | undefined): page is PausablePage {
  return page !== undefined && "active" in page;
}

const pageAddress = () => location.pathname + location.search;

/** An address of this release, without its ingress prefix. Home Assistant has other pages at the same origin. */
function releasePath({ origin, pathname }: URL) {
  const prefix = appHref("/").slice(0, -1);
  return origin === location.origin && pathname.startsWith(`${prefix}/`) ? pathname.slice(prefix.length) : undefined;
}

/** The server admits the document. The shell checks access again, then places the page for its address. */
export async function openRelease(root: HTMLElement, product: Product) {
  const shell = new ReleaseShell(root, product);
  let runtime: BrowserRuntime;
  try {
    runtime = await releaseRuntime();
  } catch {
    shell.unavailable("This page");
    return () => root.replaceChildren();
  }
  const guard = trackAccess(runtime, shell.view(runtime), () => shell.requiresProfile);
  return () => {
    guard.dispose();
    shell.dispose();
    root.replaceChildren();
  };
}

class ReleaseShell {
  readonly #frame = new Prism3dFrame();
  readonly #main: HTMLElement;
  readonly #manifest;
  readonly #listeners = new AbortController();
  readonly #scroll: ScrollMemory;
  readonly #unsaved: UnsavedChanges;
  /** The selected destination, kept while access is unverified. */
  #current = "";
  /** What the current page was placed for. */
  #opened: { readonly route: ReleaseRoute | undefined; readonly address: string } | undefined;
  #session: { readonly access: Access; readonly runtime: BrowserRuntime } | undefined;
  #verified = false;
  #page: HTMLElement | undefined;
  #placing: symbol | undefined;

  constructor(
    private readonly root: HTMLElement,
    private readonly product: Product,
  ) {
    const document = root.ownerDocument;
    this.#manifest = readReleaseManifest(document);
    this.#main = document.createElement("main");
    this.#main.addEventListener("projects-destination", this.#select);
    this.#frame.product = product;
    this.#frame.append(this.#main);
    this.#status("Checking workshop access…");
    root.replaceChildren(this.#frame);
    const { signal } = this.#listeners;
    this.#scroll = new ScrollMemory(window, this.#main, signal);
    this.#unsaved = new UnsavedChanges(this.#main, root, signal);
    document.addEventListener("click", this.#follow, { signal });
    window.addEventListener("popstate", this.#return, { signal });
  }

  get requiresProfile() {
    return this.product === "projects" || requiresProfile(this.#manifest, appPath());
  }

  dispose() {
    this.#listeners.abort();
  }

  view(runtime: BrowserRuntime) {
    return {
      show: (access: Access) => this.#show(access, runtime),
      failed: (status: FailureStatus, retry: () => void) => this.#failed(status, retry, runtime),
      replaced: () => {
        this.#discard();
        this.root.replaceChildren();
      },
    };
  }

  unavailable(label: string) {
    const alert = this.#notice("alert", `${label} could not load. Reload the page to try again.`);
    alert.dataset["error"] = "publication_unavailable";
  }

  #show(access: Access, runtime: BrowserRuntime) {
    this.#session = { access, runtime };
    this.#verified = true;
    if (this.#page) this.#attach(this.#page);
    else if (!this.#placing) this.#open(releaseRoute(this.#manifest, appPath(), access), runtime);
    this.#frame.current = this.#current;
    this.#frame.accessRole = access.role;
  }

  #open(route: ReleaseRoute | undefined, runtime: BrowserRuntime) {
    this.#opened = { route, address: pageAddress() };
    this.#current = route?.label ?? "";
    if (!route) return this.unavailable("This page");
    document.title = pageTitle(route, this.product);
    void this.#place(route, runtime);
  }

  /** Whether the open page is still the one for the address, or follows the address itself. */
  #stillOpen(route: ReleaseRoute | undefined) {
    const opened = this.#opened;
    if (opened?.route?.tag !== route?.tag) return false;
    return opened?.address === pageAddress() || followsAddress(route?.tag);
  }

  /** Open the address in this page. Keyboard focus and the scroll position move with it. */
  #move(top: number) {
    const session = this.#session;
    if (!session) return;
    this.#discard();
    this.#show(session.access, session.runtime);
    takeFocus(this.#main);
    this.#scroll.restore(top);
  }

  #follow = (event: MouseEvent) => {
    const link = followedLink(event);
    const url = link && new URL(link.href);
    if (!url || !this.#opens(url)) return;
    event.preventDefault();
    if (url.href !== location.href) history.pushState(null, "", url);
    this.#move(0);
  };

  #opens(url: URL) {
    const path = releasePath(url);
    if (path === undefined || !this.#session || !this.#verified) return false;
    return !withinPage(url) && opensHere(this.#manifest, path, this.#session.access);
  }

  #return = () => {
    if (!this.#session) return;
    const { access } = this.#session;
    const path = appPath();
    if (this.#stillOpen(releaseRoute(this.#manifest, path, access))) return;
    // The new address opens once access is verified again.
    if (!this.#verified) this.#discard();
    else if (access.role === "guest" && requiresProfile(this.#manifest, path)) location.reload();
    else this.#move(this.#scroll.here);
  };

  #failed(status: FailureStatus, retry: () => void, runtime: BrowserRuntime) {
    this.#verified = false;
    this.#frame.current = null;
    this.#frame.accessRole = null;
    const ingress = isIngress();
    if (status === 503 && !ingress) this.#suspend(runtime);
    else this.#discard();
    const message = this.root.ownerDocument.createElement("div");
    this.#replaceNotice(message);
    showAccessFailure(message, status, retry, ingress && this.product === "filament");
  }

  /** A short outage hides the visit. The same page returns once access is verified again. */
  #suspend(runtime: BrowserRuntime) {
    if (pausable(this.#page)) {
      this.#page.active = false;
      this.#page.style.display = "none";
      return;
    }
    // Detach the page's readers before clearing access, so the page does not see a sign-out.
    this.#page?.remove();
    this.#placing = undefined;
    runtime.setSession(null);
  }

  #discard() {
    this.#unsaved.close();
    this.#placing = undefined;
    this.#opened = undefined;
    this.#page?.remove();
    this.#page = undefined;
  }

  async #place(route: ReleaseRoute, runtime: BrowserRuntime) {
    const placing = Symbol(route.tag);
    this.#placing = placing;
    this.#status(`Loading ${route.label}…`);
    const page = await placePublished(route.owner, route.tag).catch(() => undefined);
    if (this.#placing !== placing) return;
    if (!page) {
      this.unavailable(route.label);
      return;
    }
    const { product } = this;
    configurePage(page, { product, runtime, apps: this.#manifest.apps }, new URL(location.href));
    this.#page = page;
    this.#attach(page);
  }

  #attach(page: HTMLElement) {
    if (pausable(page)) {
      page.active = true;
      page.style.removeProperty("display");
    }
    if (page.parentElement === this.#main) this.#clearNotice();
    else this.#main.replaceChildren(page);
  }

  #select = (event: Event) => {
    if (!(event instanceof CustomEvent) || typeof event.detail !== "string") return;
    this.#current = event.detail;
    this.#frame.current = event.detail;
  };

  #status(text: string) {
    this.#notice("status", text);
  }

  #notice(role: "alert" | "status", text: string) {
    const notice = this.root.ownerDocument.createElement("p");
    notice.setAttribute("role", role);
    notice.dataset["shellNotice"] = "";
    notice.textContent = text;
    this.#replaceNotice(notice);
    return notice;
  }

  #replaceNotice(notice: HTMLElement) {
    this.#clearNotice();
    this.#main.prepend(notice);
  }

  #clearNotice() {
    for (const child of [...this.#main.children]) if (child !== this.#page) child.remove();
  }
}
