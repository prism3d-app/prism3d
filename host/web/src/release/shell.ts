import type { Access, BrowserRuntime } from "../../../../shared/web/src/runtime";
import { appPath, isIngress } from "../app-path";
import { Prism3dFrame, type Product } from "../frame/frame";
import { type FailureStatus, trackAccess } from "../release-access";
import { readReleaseManifest } from "../release-manifest";
import { showAccessFailure } from "./access-failure";
import { placePublished, releaseRuntime } from "./document";
import { configurePage } from "./page";
import { type ReleaseRoute, releaseRoute, requiresProfile } from "./routes";

type PausablePage = HTMLElement & { active: boolean };

function pausable(page: HTMLElement | undefined): page is PausablePage {
  return page !== undefined && "active" in page;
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
  const guard = trackAccess(runtime, shell.view(runtime), shell.requiresProfile);
  return () => {
    guard.dispose();
    root.replaceChildren();
  };
}

class ReleaseShell {
  readonly #frame = new Prism3dFrame();
  readonly #main: HTMLElement;
  readonly #manifest;
  readonly #path = appPath();
  /** The selected destination, kept while access is unverified. */
  #current: string | undefined;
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
  }

  get requiresProfile() {
    return this.product === "projects" || requiresProfile(this.#manifest, this.#path);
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
    const route = releaseRoute(this.#manifest, this.#path, access);
    this.#current ??= route?.label ?? "";
    this.#frame.current = this.#current;
    this.#frame.accessRole = access.role;
    if (this.#page) this.#attach(this.#page);
    else if (!route) this.unavailable("This page");
    else if (!this.#placing) void this.#place(route, runtime);
  }

  #failed(status: FailureStatus, retry: () => void, runtime: BrowserRuntime) {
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
    this.#placing = undefined;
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
