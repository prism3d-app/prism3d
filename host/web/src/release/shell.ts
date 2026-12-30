import { followedLink } from "../../../../shared/web/src/links";
import type { Access, BrowserRuntime } from "../../../../shared/web/src/runtime";
import { accessEnding } from "../../../../shared/web/src/unsaved";
import { appPath, isIngress } from "../app-path";
import { Prism3dFrame, type Product } from "../frame/frame";
import { type FailureStatus, trackAccess } from "../release-access";
import { readReleaseManifest } from "../release-manifest";
import { showAccessFailure } from "./access-failure";
import type { BrowserWarning, WarningActions } from "./browser-session";
import { showBrowserWarning } from "./browser-warning";
import { placePublished, releaseRuntime } from "./document";
import { LastPages, whenMissing } from "./last-pages";
import { ShellNotice } from "./notice";
import { showOpenWork } from "./open-work";
import { configurePage, pageAddress, pageTitle, pausable, staysOnPage, takeFocus } from "./page";
import { opensHere, type ReleaseRoute, releasePath, releaseRoute } from "./routes";
import { ScrollMemory } from "./scroll-memory";
import { UnsavedChanges, withinPage } from "./unsaved-changes";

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
  const guard = trackAccess(runtime, shell.view(runtime));
  return () => {
    guard.dispose();
    shell.dispose();
    root.replaceChildren();
  };
}

class ReleaseShell {
  readonly #frame = new Prism3dFrame();
  readonly #main: HTMLElement;
  readonly #browserWarning: HTMLElement;
  readonly #manifest;
  readonly #listeners = new AbortController();
  readonly #notice: ShellNotice;
  readonly #last: LastPages;
  readonly #scroll: ScrollMemory;
  readonly #unsaved: UnsavedChanges;
  /** The selected destination, kept while access is unverified. */
  #current = "";
  #opened: { readonly route: ReleaseRoute | undefined; readonly address: string } | undefined;
  #session: { readonly access: Access; readonly runtime: BrowserRuntime } | undefined;
  #verified = false;
  #page: HTMLElement | undefined;
  #placing: symbol | undefined;
  #settle: (() => void) | undefined;

  constructor(
    private readonly root: HTMLElement,
    private readonly product: Product,
  ) {
    const document = root.ownerDocument;
    this.#manifest = readReleaseManifest(document);
    this.#main = document.createElement("main");
    this.#browserWarning = document.createElement("section");
    this.#browserWarning.className = "browser-warning";
    this.#browserWarning.hidden = true;
    this.#main.append(this.#browserWarning);
    this.#notice = new ShellNotice(this.#main);
    this.#main.addEventListener("projects-destination", this.#select);
    this.#frame.product = product;
    this.#frame.append(this.#main);
    this.#notice.status("Checking workshop access…");
    root.replaceChildren(this.#frame);
    const { signal } = this.#listeners;
    this.#last = new LastPages(this.#manifest, signal, () => this.#verified);
    this.#scroll = new ScrollMemory(window, this.#main, signal, () => this.#verified);
    this.#unsaved = new UnsavedChanges(this.#main, root, signal);
    document.addEventListener("click", this.#follow, { signal });
    window.addEventListener("popstate", this.#return, { signal });
    window.addEventListener("filament:navigate", this.#select, { signal });
    window.addEventListener(accessEnding, this.#forget, { signal });
  }

  dispose() {
    this.#listeners.abort();
  }

  view(runtime: BrowserRuntime) {
    showOpenWork(this.#frame, runtime.openWork, this.#manifest, this.#listeners.signal);
    return {
      show: (access: Access) => this.#show(access, runtime),
      failed: (status: FailureStatus, retry: () => void) => this.#failed(status, retry, runtime),
      warning: (warning: BrowserWarning | undefined, actions: WarningActions) => {
        const hadFocus = this.#browserWarning.contains(this.root.ownerDocument.activeElement);
        showBrowserWarning(this.#browserWarning, warning, actions);
        if (!warning && hadFocus) takeFocus(this.#main);
      },
      replaced: () => {
        this.#forget();
        this.root.replaceChildren();
      },
    };
  }

  unavailable(label: string) {
    this.#notice.unavailable(label);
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
    this.#last.remember();
    this.#current = route?.label ?? "";
    this.#frame.navigationPath = appPath();
    if (!route) return this.unavailable("This page");
    document.title = pageTitle(route, this.product);
    void this.#place(route, runtime);
  }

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
    if (!link || !this.#session) return;
    const current = releaseRoute(this.#manifest, appPath(), this.#session.access)?.destination;
    const last = this.#last.of(link, current);
    const url = last ?? new URL(link.href);
    if (!this.#opens(url)) return;
    event.preventDefault();
    this.#last.remember();
    this.#scroll.remember();
    const top = last ? this.#scroll.at(last) : 0;
    if (url.href !== location.href) history.pushState(null, "", url);
    this.#move(top);
    if (!last) return;
    const verified = () => this.#verified;
    this.#settle = whenMissing(this.#main, verified, () => this.#startOver(link.href));
  };

  #startOver(start: string) {
    history.replaceState(null, "", start);
    this.#move(0);
  }

  #opens(url: URL) {
    const path = releasePath(url);
    if (path === undefined || !this.#session || !this.#verified) return false;
    return !withinPage(url) && opensHere(this.#manifest, path, this.#session.access);
  }

  #return = () => {
    if (!this.#session) return;
    const { access } = this.#session;
    const path = appPath();
    if (staysOnPage(this.#opened, releaseRoute(this.#manifest, path, access))) {
      this.#select();
      return;
    }
    // The new address opens once access is verified again.
    if (!this.#verified) this.#discard();
    else this.#move(this.#scroll.at(location));
  };

  #failed(status: FailureStatus, retry: () => void, runtime: BrowserRuntime) {
    this.#verified = false;
    this.#frame.current = null;
    this.#frame.accessRole = null;
    const ingress = isIngress();
    if (status !== 503) this.#forget();
    else if (!ingress) this.#suspend(runtime);
    else this.#discard();
    const message = this.root.ownerDocument.createElement("div");
    this.#notice.replace(message);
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
    this.#settle?.();
    this.#placing = undefined;
    this.#opened = undefined;
    this.#page?.remove();
    this.#page = undefined;
  }

  async #place(route: ReleaseRoute, runtime: BrowserRuntime) {
    const placing = Symbol(route.tag);
    this.#placing = placing;
    this.#notice.status(`Loading ${route.label}…`);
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
    this.#notice.clear();
    if (page.parentElement !== this.#main) this.#main.append(page);
  }

  #select = () => {
    if (!this.#verified || !this.#session) return;
    this.#last.remember();
    const path = appPath();
    const route = releaseRoute(this.#manifest, path, this.#session.access);
    this.#opened = { route, address: pageAddress() };
    if (route) document.title = pageTitle(route, this.product);
    this.#current = route?.label ?? "";
    this.#frame.current = this.#current;
    this.#frame.navigationPath = path;
  };

  #forget = () => {
    this.#verified = false;
    this.#session = undefined;
    this.#discard();
    this.#last.forget();
    this.#scroll.forget();
  };
}
