import { html, nothing } from "lit";
import { type SectionContext, settingsHref } from "../../../../../../shared/web/src/settings";
import { type StoreView, storeHref, storeList } from "../../sections/stores/address";
import { storesEntry } from "../../sections/stores/view";
import { type Category, categories, categoryHref, type PersonalView } from "./address";
import "../../sections/ai-providers/section";
import "../../sections/approve-browser/section";
import "../../sections/capture/section";
import "../../sections/devices/section";
import "../../sections/home-assistant/section";
import "../../sections/link-account/section";
import "../../sections/network/network";
import "../../sections/network/network.css";
import "../../sections/notifications/section";
import "../../sections/people/people";
import "../../sections/people/people.css";
import "../../sections/release-updates/section";
import "../../sections/release-updates/release-updates.css";
import "../../sections/sign-in/sign-in";
import "../../sections/sign-in/sign-in.css";
import "../../sections/stores/section";

export function sharedCategories(context: Pick<SectionContext, "session" | "capture" | "notifications" | "devices">) {
  const shared: Category[] = ["general", "storage"];
  if (context.session.access.role === "admin") {
    if (context.devices) shared.push("devices");
    if (context.notifications) shared.push("notifications");
    if (context.capture) shared.push("capture");
  }
  return shared;
}

export function capture(context: SectionContext) {
  return html`<settings-capture ?hidden=${!context.visible} .settings=${context}></settings-capture>`;
}

export function devices(context: SectionContext, requested: boolean, linking: boolean) {
  if (!context.devices) return nothing;
  if (context.session.access.role !== "admin") {
    return requested
      ? html`<p role="status" data-code="devices_denied">Only an Admin can manage connections and links.</p>`
      : nothing;
  }
  return html`<settings-devices ?hidden=${!context.visible} .settings=${context} .linking=${linking}></settings-devices>`;
}

export function notifications(context: SectionContext, requested: boolean) {
  if (!context.notifications) return nothing;
  if (context.session.access.role !== "admin") {
    return requested
      ? html`<p role="status" data-code="notifications_denied">Only a workshop Admin can manage notification destinations.</p>`
      : nothing;
  }
  return html`<settings-notifications ?hidden=${!context.visible} .settings=${context}></settings-notifications>`;
}

export function generalPane(
  context: SectionContext,
  privateAccounts: HTMLElement | undefined,
  view: StoreView | undefined,
  personal: PersonalView | undefined,
  pairingCode: string | undefined,
) {
  if (personal && context.visible) return personalPane(context, personal, pairingCode);
  const stores = storeView(context, view);
  const visible = context.visible && !stores;
  return html`<div ?hidden=${!visible}>${general({ ...context, visible }, privateAccounts)}</div>
    ${
      stores
        ? html`<settings-stores class="settings-page-stores-panel" .settings=${context} .view=${stores}
      data-view=${stores.kind} ?data-standalone=${singleStoreApp(context)}></settings-stores>`
        : nothing
    }`;
}

function personalPane(context: SectionContext, view: PersonalView, pairingCode: string | undefined) {
  if (view === "approve-browser")
    return html`<settings-approve-browser .settings=${context} .code=${pairingCode}></settings-approve-browser>`;
  if (view === "signed-in-browsers") return html`<settings-browsers .settings=${context}></settings-browsers>`;
  if (view === "your-sign-in") return html`<settings-people .personal=${true} .settings=${context}></settings-people>`;
  return html`<settings-link-account .settings=${context} .provider=${view === "link-google" ? "google" : "github"}>
  </settings-link-account>`;
}

function storeView(context: SectionContext, view: StoreView | undefined) {
  if (!context.visible || !context.stores || !view) return null;
  return context.session.access.role === "admin" ? view : storeList;
}

function singleStoreApp(context: SectionContext) {
  return context.installed.filter(({ id }) => id === "printers" || id === "filament").length === 1;
}

function general(context: SectionContext, privateAccounts: HTMLElement | undefined) {
  const ingress = Boolean(context.ingressPath);
  const admin = context.session.access.role === "admin";
  const localAdmin = !ingress && admin;
  return html`
    <div class="settings-page-columns">
      ${identity(context, ingress, localAdmin)}
      ${integrations(context, admin || ingress)}
      ${privateAccounts ?? nothing}
      ${network(context, localAdmin)}
      <settings-release-updates .settings=${context}></settings-release-updates>
      ${context.stores ? storesEntry(context) : nothing}
    </div>
    ${roleNote(context, ingress || admin)}
  `;
}

function identity(context: SectionContext, ingress: boolean, localAdmin: boolean) {
  if (ingress) return nothing;
  return html`
    ${localAdmin ? html`<settings-sign-in .settings=${context}></settings-sign-in>` : nothing}
    ${
      localAdmin
        ? html`<settings-people .settings=${context}></settings-people>`
        : html`<section class="settings-page-card" id="people" tabindex="-1" aria-labelledby="settings-your-sign-in-entry">
            <h2 class="settings-page-card-title" id="settings-your-sign-in-entry">Your sign-in</h2>
            <p>Manage your signed-in browsers, passkeys and linked accounts.</p>
            <a class="link-chip" href="/settings?view=your-sign-in">Manage your sign-in</a>
          </section>`
    }
  `;
}

function integrations(context: SectionContext, showClimate: boolean) {
  return html`
    ${
      context.climate && showClimate
        ? html`<settings-home-assistant .settings=${context}></settings-home-assistant>`
        : nothing
    }
    ${context.aiProviders ? html`<settings-ai-providers .settings=${context}></settings-ai-providers>` : nothing}
  `;
}

function network(context: SectionContext, localAdmin: boolean) {
  const filament = context.installed.some(({ id }) => id === "filament");
  return localAdmin && filament ? html`<settings-network .settings=${context}></settings-network>` : nothing;
}

function roleNote(context: SectionContext, managesSignIn: boolean) {
  if (!context.standaloneFilament || managesSignIn) return nothing;
  return html`<p class="quiet">
    Sign-in, people and network are set up by a Filament Admin. Your own devices and recovery codes are yours to
    manage here.
  </p>`;
}

export function categoryUnavailable(label: string | undefined) {
  return label
    ? html`<p class="settings-page-unavailable" role="status">${label} settings are not available here.</p>`
    : nothing;
}

function storesBack(context: SectionContext, view: StoreView | undefined) {
  const stores = storeView(context, view);
  if (!stores) return nothing;
  const list = stores.kind === "list";
  const href = list ? settingsHref(context.ingressPath, "/settings#stores") : storeHref(context.ingressPath, storeList);
  return html`<a class="link-chip" href=${href}><span aria-hidden="true">‹</span> ${list ? "General" : "Stores"}</a>`;
}

export function settingsHeader(
  context: SectionContext,
  active: Category,
  visible: ReadonlySet<Category>,
  view: StoreView | undefined,
  personal: PersonalView | undefined,
) {
  const nested = personal !== "your-sign-in";
  return html`
    <header class="heading settings-page-header">
      <div><h1 class="settings-page-title">Settings</h1></div>
      ${
        personal
          ? html`<a class="link-chip" href=${nested ? "/settings?view=your-sign-in" : "/settings#people"}>
              <span aria-hidden="true">‹</span> ${nested ? "Your sign-in" : "General"}</a>`
          : storesBack(context, view)
      }
    </header>
    <nav class="settings-page-categories" aria-label="Settings categories">
      ${categories.map(({ id, label }) =>
        visible.has(id)
          ? html`<a class="settings-page-category" href=${categoryHref(context.ingressPath, id)}
              aria-current=${active === id ? "page" : nothing}>${label}</a>`
          : nothing,
      )}
    </nav>
  `;
}
