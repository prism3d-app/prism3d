import type { Access } from "@prism3d/shared/runtime";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import type { Destination } from "../../../../shared/web/src/manifest";
import { appPath, isIngress, loginPath } from "../app-path";
import { destinationKey } from "../release/routes";
import { type ReleaseManifest, readReleaseManifest, releaseNavigation } from "../release-manifest";
import { github, mark, sidebarIcon } from "./icons";
import { NavigationGroups } from "./navigation-group";
import { OpenWorkView } from "./open-work";
import { PhoneMenu } from "./phone-menu";
import { type Build, filamentBrand, installedBuild, repository, sidebarAbout } from "./sidebar-about";
import { type SidebarLinkOptions, sidebarLink, sidebarWidthButton } from "./sidebar-link";
import { readCollapsed, saveCollapsed } from "./sidebar-preference";
import { session } from "./sidebar-session";
import { SidebarTooltips, trackScroll } from "./tooltips";
import "./frame.css";
import "./sidebar-about.css";
import "./sidebar-help.css";
import "./sidebar-session.css";

const products = {
  prism3d: { brand: "Prism3D", menu: "Workshop" },
  filament: { brand: filamentBrand, menu: filamentBrand },
  projects: { brand: "Projects", menu: "Projects" },
};

export type Product = keyof typeof products;
type Navigation = ReturnType<typeof releaseNavigation>;
let nextId = 0;

/**
 * The release frame owns chrome only. Append the owning screen as a direct <main> child.
 * Leave current and access-role unset while access is unverified.
 */
export class Prism3dFrame extends LitElement {
  static override properties = {
    product: { type: String },
    current: { type: String },
    navigationPath: { attribute: false },
    accessRole: { type: String, attribute: "access-role" },
    build: { attribute: false },
    collapsed: { type: Boolean, reflect: true, attribute: "data-sidebar-collapsed" },
    aboutOpen: { state: true },
  };

  declare product: Product;
  declare current: string | null;
  declare navigationPath: string;
  declare accessRole: Access["role"] | null;
  declare build: Build;
  declare private collapsed: boolean;
  declare private aboutOpen: boolean;

  readonly #tips = new SidebarTooltips(this);
  readonly #groups = new NavigationGroups(this, this.#tips);
  readonly #menu = new PhoneMenu(this, this.#groups.menuClosed);
  readonly openWork = new OpenWorkView(this, this.#tips, () => destinationKey(this.#manifest, this.navigationPath));
  readonly #id = ++nextId;
  #manifest: ReleaseManifest = { apps: [] };

  constructor() {
    super();
    this.product = "prism3d";
    this.current = null;
    this.navigationPath = "";
    this.accessRole = null;
    this.build = installedBuild;
    this.collapsed = false;
    this.aboutOpen = false;
  }

  override connectedCallback() {
    super.connectedCallback();
    if (!this.hasUpdated) this.collapsed = readCollapsed(this.ownerDocument);
    this.#manifest = readReleaseManifest(this.ownerDocument);
    this.ownerDocument.addEventListener("keydown", this.#escape);
    this.requestUpdate();
  }

  override disconnectedCallback() {
    this.ownerDocument.removeEventListener("keydown", this.#escape);
    this.#tips.dismiss();
    super.disconnectedCallback();
  }

  protected override createRenderRoot() {
    // Lit owns only the range before this marker. The route's <main> and its
    // contents can render, update, and unmount independently of the chrome.
    const marker = this.ownerDocument.createComment("end of frame chrome");
    this.prepend(marker);
    this.renderOptions.renderBefore = marker;
    return this;
  }

  get #verified() {
    const { current, accessRole: role } = this;
    return current !== null && (role === "guest" || role === "member" || role === "admin");
  }

  protected override willUpdate() {
    if (this.#verified) return;
    this.#menu.reset();
    this.#groups.reset();
  }

  protected override updated(changed: PropertyValues) {
    if (!changed.has("aboutOpen") || !this.aboutOpen) return;
    const trigger = this.#aboutButton();
    // The disclosure grows above the trigger and can push it out of the scrollport.
    trigger?.focus({ preventScroll: true });
    trigger?.scrollIntoView({ block: "nearest" });
  }

  protected override render() {
    const product = this.product ?? "prism3d";
    const names = products[product] ?? products.prism3d;
    const navId = `prism3d-navigation-${this.#id}`;
    const verified = this.#verified;
    // Standalone Projects has always treated its local host as a profile for navigation.
    const role = product === "projects" && this.accessRole === "guest" ? "member" : (this.accessRole ?? "guest");
    const guest = role === "guest";
    const navigation = verified ? releaseNavigation(this.#manifest, role) : undefined;
    return html`
      <aside class="sidebar" ?data-menu-open=${verified && this.#menu.open} @focusout=${this.#menu.leave}>
        <div class="sidebar-top">
          <div class="sidebar-brand" data-product=${product}>${mark}<span>${names.brand}</span></div>
          ${verified ? this.#menuButton(navId, names.menu) : nothing}
        </div>
        <div class="sidebar-middle" @scroll=${this.#scroll}>
          ${navigation ? this.#navigation(navId, navigation, guest) : nothing}
          ${this.collapsed ? nothing : this.#footer(product, navigation, guest)}
        </div>
        ${sidebarWidthButton(this.collapsed, this.#tips, this.#toggleWidth)}
        ${this.openWork.announcement()}
      </aside>
      ${this.openWork.status()}`;
  }

  #menuButton(navId: string, title: string) {
    const { open } = this.#menu;
    return html`
      ${open ? html`<span class="sidebar-menu-title">${title}</span>` : nothing}
      <button type="button" class="sidebar-menu-button" aria-label=${open ? nothing : "Menu"}
        aria-expanded=${open} aria-controls=${navId} @click=${this.#menu.toggle}>
        ${open ? "Close" : sidebarIcon("M2 4h16M2 10h16M2 16h16")}
      </button>`;
  }

  #navigation(id: string, navigation: Navigation, guest: boolean) {
    const page = this.ownerDocument;
    return html`
      <nav id=${id} aria-label="Main" class="sidebar-links">
        ${this.#groups.primary(id, navigation.primary, this.collapsed, this.#link)}
        ${this.openWork.links(this.collapsed)}
        ${guest && !isIngress(page) ? this.#signIn(page) : nothing}
        ${this.#menu.open ? this.#menuEnd(navigation, guest) : nothing}
      </nav>`;
  }

  /** What the wide sidebar keeps in its footer. */
  #menuEnd({ automations, settings, help }: Navigation, guest: boolean) {
    const links = [automations, settings, help].filter((item) => item !== undefined);
    return html`${links.map((item) => this.#link(item, { phoneOnly: true }))}${this.#session(guest, "menu")}`;
  }

  /** Sign out, for a signed-in profile outside ingress, then this browser's theme. */
  #session(guest: boolean, place: "menu" | "footer") {
    const signedIn = this.#verified && !guest && !isIngress(this.ownerDocument);
    return session(place, signedIn, `prism3d-theme-${place}-${this.#id}`, () => this.requestUpdate());
  }

  #signIn(page: Document) {
    const { search, hash } = page.location;
    return this.#link(
      { label: "Sign in", path: loginPath(appPath(page) + search + hash) },
      { tip: this.collapsed, icon: "M10 3h7v14h-7M3 10h10m-4-4 4 4-4 4" },
    );
  }

  #link = (item: Destination, options?: SidebarLinkOptions) =>
    sidebarLink(item, this, this.#tips, this.#select, options);

  #select = () => {
    this.#groups.dismissRail();
    this.#menu.dismiss();
  };

  #scroll = (event: Event) => {
    trackScroll(event);
    this.#groups.placeFlyout();
  };

  #footer(product: Product, navigation: Navigation | undefined, guest: boolean) {
    const tips = this.#tips;
    const label = "Prism3D on GitHub";
    return html`
      <div class="sidebar-footer">
        <div class="sidebar-help">
          ${sidebarAbout(`prism3d-about-${this.#id}`, product === "filament", this.build, this.aboutOpen, this.#toggleAbout, this.#closeAbout)}
          <a class="sidebar-github" href=${repository} target="_blank" rel="noreferrer" aria-label=${label} data-sidebar-tooltip="github"
            @pointerenter=${tips.enter} @pointerleave=${tips.leave} @focus=${tips.focus}
            @blur=${tips.blur} @pointerdown=${tips.pointerDown}>
            ${github}${tips.label("github", label)}
          </a>
          ${navigation?.help ? this.#link(navigation.help) : nothing}
        </div>
        ${navigation?.automations ? this.#link(navigation.automations) : nothing}
        ${navigation?.settings ? this.#link(navigation.settings) : nothing}
        ${this.#session(guest, "footer")}
      </div>`;
  }

  #aboutButton() {
    return this.querySelector<HTMLButtonElement>(":scope > .sidebar .sidebar-about-button");
  }

  #toggleAbout = () => {
    if (this.aboutOpen) this.#closeAbout();
    else this.aboutOpen = true;
  };

  #closeAbout = () => {
    this.aboutOpen = false;
    this.#aboutButton()?.focus();
  };

  #toggleWidth = (event: MouseEvent) => {
    // Clear tooltips whose controls disappear, but keep the width button's keyboard focus.
    if (this.#groups.focusInPanel && event.currentTarget instanceof HTMLButtonElement)
      event.currentTarget.focus({ preventScroll: true });
    if (this.collapsed || this.aboutOpen) this.#tips.dismiss();
    this.collapsed = !this.collapsed;
    this.aboutOpen = false;
    saveCollapsed(this.ownerDocument, this.collapsed);
  };

  #escape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.composedPath().some((node) => node instanceof HTMLDialogElement)) return;
    this.#tips.dismiss();
    if (!event.defaultPrevented && !this.#groups.dismissRail()) this.#menu.dismiss();
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "prism3d-frame": Prism3dFrame;
  }
}

customElements.define("prism3d-frame", Prism3dFrame);
