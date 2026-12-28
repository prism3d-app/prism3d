import type { ReactiveController, ReactiveControllerHost } from "lit";
import { appPath } from "../../../../../../shared/web/src/app-path";
import { followedLink } from "../../../../../../shared/web/src/links";
import { isPrintUploads, PRINT_UPLOADS } from "../../../../../../shared/web/src/print-uploads";

type Point = { href: string; top: number };

/** The upload component keeps its list and detail together, independently of Library visits. */
export class UploadNavigation implements ReactiveController {
  path = PRINT_UPLOADS;
  arrived = false;
  point: Point | undefined;
  #last: Point | undefined;

  constructor(private readonly host: ReactiveControllerHost & HTMLElement) {
    host.addController(this);
  }

  hostConnected() {
    this.path = appPath(this.host.ownerDocument);
    this.host.addEventListener("click", this.#follow);
    this.host.ownerDocument.defaultView?.addEventListener("popstate", this.#back);
  }

  hostDisconnected() {
    this.host.removeEventListener("click", this.#follow);
    this.host.ownerDocument.defaultView?.removeEventListener("popstate", this.#back);
  }

  forget() {
    this.#last = undefined;
    this.point = undefined;
  }

  restore(point: Point) {
    const link = [...this.host.querySelectorAll<HTMLAnchorElement>("a[href]")].find((a) => a.href === point.href);
    if (!link) return false;
    this.host.ownerDocument.defaultView?.scrollTo(0, point.top);
    link.focus({ preventScroll: true });
    return true;
  }

  #follow = (event: MouseEvent) => {
    const view = this.host.ownerDocument.defaultView;
    const link = followedLink(event);
    if (!view || !link || !this.host.contains(link) || link.origin !== view.location.origin) return;
    // These are static app-relative links, translated at the ingress boundary.
    const path = link.dataset["uploadPath"];
    if (!path || !isPrintUploads(path)) return;
    event.preventDefault();
    if (this.path === PRINT_UPLOADS) this.#last = { href: link.href, top: view.scrollY };
    view.history.pushState(null, "", link.href);
    this.#move(path);
  };

  #back = () => this.#move(appPath(this.host.ownerDocument));

  #move(path: string) {
    if (!isPrintUploads(path) || this.path === path) return;
    this.path = path;
    this.point = path === PRINT_UPLOADS ? this.#last : undefined;
    this.arrived = true;
    this.host.requestUpdate();
  }
}
