import { html, nothing } from "lit";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import { type Category, categories, categoryHref } from "./address";
import "../../sections/ai-providers/section";
import "../../sections/capture/section";
import "../../sections/devices/section";
import "../../sections/home-assistant/section";
import "../../sections/network/network";
import "../../sections/network/network.css";
import "../../sections/notifications/section";
import "../../sections/people/people";
import "../../sections/people/people.css";
import "../../sections/release-updates/section";
import "../../sections/release-updates/release-updates.css";
import "../../sections/sign-in/sign-in";
import "../../sections/sign-in/sign-in.css";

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

export function general(context: SectionContext, privateAccounts: HTMLElement | undefined) {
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
    </div>
    ${roleNote(context, ingress || admin)}
  `;
}

function identity(context: SectionContext, ingress: boolean, localAdmin: boolean) {
  return html`
    ${localAdmin ? html`<settings-sign-in .settings=${context}></settings-sign-in>` : nothing}
    ${ingress ? nothing : html`<settings-people .settings=${context}></settings-people>`}
  `;
}

function integrations(context: SectionContext, showClimate: boolean) {
  return html`
    ${
      context.climate && showClimate
        ? html`<settings-home-assistant .settings=${context}></settings-home-assistant>`
        : nothing
    }
    ${context.invoiceAi ? html`<settings-ai-providers .settings=${context}></settings-ai-providers>` : nothing}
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

export function settingsHeader(ingressPath: string, active: Category, visible: ReadonlySet<Category>) {
  return html`
    <header class="heading settings-page-header">
      <div><h1 class="settings-page-title">Settings</h1></div>
    </header>
    <nav class="settings-page-categories" aria-label="Settings categories">
      ${categories.map(({ id, label }) =>
        visible.has(id)
          ? html`<a class="settings-page-category" href=${categoryHref(ingressPath, id)}
              aria-current=${active === id ? "page" : nothing}>${label}</a>`
          : nothing,
      )}
    </nav>
  `;
}
