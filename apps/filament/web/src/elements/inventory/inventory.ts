import { runtimeFor } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { isIngress } from "../../app-path";
import { currentPlace, focusArrival, navigate, navigationEvent } from "../../data/location";
import { MY_SPOOLS, mySpoolsAddress } from "../../data/remembered-search";
import { signInHere, watchSession } from "../../host";
import { link } from "../../link";
import { publication } from "../../publication";
import { routeAt, scannedSpool } from "../../routes";
import "./inventory.css";

type Place = ReturnType<typeof currentPlace>;

const inFilament = (path: string) => path === "/filament" || path.startsWith("/filament/");

/** The app's root and a scanned label stand for another address. */
function redirect({ path, search }: Place) {
  if (path === "/filament" || !path) return search ? MY_SPOOLS + search : mySpoolsAddress();
  const scan = scannedSpool(path);
  return scan && `/filament/spools/${scan}${search}`;
}

/** Layout only: match the address and place its owner element with route inputs. */
class Inventory extends LitElement {
  static override properties = { active: { attribute: false } };
  declare active: boolean;
  /** The last Filament address. It stays while the address belongs to another app. */
  #place: Place | undefined;

  constructor() {
    super();
    this.active = true;
  }

  override connectedCallback() {
    super.connectedCallback();
    window.addEventListener("popstate", this.#move);
    window.addEventListener(navigationEvent, this.#move);
    // A release opens this page at its root too.
    this.#arrive(currentPlace());
  }

  override disconnectedCallback() {
    window.removeEventListener("popstate", this.#move);
    window.removeEventListener(navigationEvent, this.#move);
    super.disconnectedCallback();
  }

  #move = () => {
    const place = currentPlace();
    if (inFilament(place.path)) this.#arrive(place);
  };

  #arrive(place: Place) {
    const elsewhere = redirect(place);
    if (elsewhere) navigate(elsewhere, true);
    else this.#show(place);
  }

  #show(place: Place) {
    const before = this.#place?.path;
    const { path } = place;
    if (before !== undefined && before !== path) this.setAttribute("data-filament-arrival", "");
    if (before !== path && !routeAt(path)?.keepScroll) window.scrollTo(0, 0);
    this.#place = place;
    this.requestUpdate();
  }

  protected override createRenderRoot() {
    return this;
  }

  protected override willUpdate() {
    watchSession(this);
  }

  protected override updated() {
    if (!routeAt(this.#place?.path ?? "")) focusArrival(this.querySelector("h1"));
  }

  protected override render() {
    if (!this.#place) return nothing;
    const session = runtimeFor(this.ownerDocument).session;
    if (!session) return isIngress() ? nothing : html`<p><a class="link link-row" href=${signInHere()}>Sign in</a></p>`;
    const { path, search } = this.#place;
    const route = routeAt(path);
    if (!route) {
      return html`<div class="empty" data-missing>
        <h1 tabindex="-1">Page not found</h1>
        <p>There is nothing at this address.</p>
        ${link(MY_SPOOLS, "Go to my spools")}
      </div>`;
    }
    return keyed(
      session,
      publication(route.tag, (node) => {
        if (node.getAttribute("search") !== search) node.setAttribute("search", search);
        if (route.id && node.getAttribute("record-id") !== route.id) node.setAttribute("record-id", route.id);
        if ("active" in node) node.active = this.active;
      }),
    );
  }
}

export { Inventory as element };
