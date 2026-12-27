import { html, LitElement, nothing } from "lit";
import { currentPlace, focusArrival, navigate, navigationEvent } from "../../data/location";
import { MY_SPOOLS, mySpoolsAddress } from "../../data/remembered-search";
import { access, signInHere } from "../../host";
import { link } from "../../link";
import { publication } from "../../publication";
import { routeAt, scannedSpool } from "../../routes";
import "./inventory.css";

type Place = ReturnType<typeof currentPlace>;

const inFilament = (path: string) => path === "/filament" || path.startsWith("/filament/");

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
    const { path, search } = place;
    const before = this.#place?.path;
    if (path === "/filament" || !path) {
      navigate(search ? MY_SPOOLS + search : mySpoolsAddress(), true);
      return;
    }
    const scan = scannedSpool(path);
    if (scan) {
      navigate(`/filament/spools/${scan}${search}`, true);
      return;
    }
    if (before !== undefined && before !== path) this.setAttribute("data-filament-arrival", "");
    if (before !== path && !routeAt(path)?.keepScroll) window.scrollTo(0, 0);
    this.#place = place;
    this.requestUpdate();
  }

  protected override createRenderRoot() {
    return this;
  }

  protected override updated() {
    if (!routeAt(this.#place?.path ?? "")) focusArrival(this.querySelector("h1"));
  }

  protected override render() {
    if (!this.#place) return nothing;
    const { path, search } = this.#place;
    const route = routeAt(path);
    if (!route) {
      return html`<div class="empty">
        <h1 tabindex="-1">Page not found</h1>
        <p>There is nothing at this address.</p>
        ${link(MY_SPOOLS, "Go to my spools")}
      </div>`;
    }
    if (route.requiresMember && access().role === "guest") {
      return html`<p><a class="link-chip" href=${signInHere()}>Sign in</a> to change filament inventory.</p>`;
    }
    return publication(route.tag, (node) => {
      if (node.getAttribute("search") !== search) node.setAttribute("search", search);
      if (route.id && node.getAttribute("record-id") !== route.id) node.setAttribute("record-id", route.id);
      if ("active" in node) node.active = this.active;
    });
  }
}

export { Inventory as element };
