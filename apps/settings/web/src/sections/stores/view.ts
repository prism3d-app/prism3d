import { html, nothing, type TemplateResult } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import { type StoreView, storeHref, storeList } from "./address";
import { homepageUrl, type Similar, type Store, type WriteError } from "./api";

const messages: Record<WriteError, string> = {
  denied: "Admin access is required to change stores. Reload Settings to verify your access.",
  save_failed: "Could not confirm the change. Your draft is still here. Try again.",
  store_changed: "This store changed. Return to Stores and review the current list.",
  store_name_invalid: "Enter a store name of up to 120 characters.",
  store_homepage_invalid: "Enter an HTTP or HTTPS homepage without sign-in details.",
};

export function storeCard(title: string, scope: "Admin" | "Workshop", content: TemplateResult, entry = false) {
  return html`<section class="settings-page-card settings-page-stores-card" id=${entry ? "stores" : "stores-directory"}
      tabindex="-1" aria-label=${title}>
    <header class="settings-page-heading-row">
      <h2 class="settings-page-card-title">${title}</h2>
      <span class="settings-page-scope">${scope}</span>
    </header>
    ${content}
  </section>`;
}

function description(context: SectionContext) {
  const shared = ["printers", "filament"].every((id) => context.installed.some((app) => app.id === id));
  return shared
    ? "Shops your workshop buys from. Printers and Filament share this list."
    : "Shops your workshop buys from.";
}

export function storesEntry(context: SectionContext) {
  const admin = context.session.access.role === "admin";
  return storeCard(
    "Stores",
    admin ? "Admin" : "Workshop",
    html`
    <p class="quiet">${description(context)}</p>
    <div>${storeLink(context, storeList, admin ? "Manage stores" : "View stores")}</div>`,
    true,
  );
}

function storeLink(context: SectionContext, view: StoreView, label: string) {
  return html`<a class="link-chip" href=${storeHref(context.ingressPath, view)}>${label}</a>`;
}

function storeRow(context: SectionContext, store: Store, editable: boolean) {
  const url = homepageUrl(store.homepage);
  return html`<li class="settings-page-stores-row" aria-label=${store.name}>
    <div><p>${store.name}</p>
      <p class="settings-page-stores-homepage">${
        url
          ? html`<a class="external-link" href=${url.href} target="_blank" rel="noopener noreferrer">${url.host} ↗</a>`
          : "No homepage"
      }</p>
    </div>
    ${
      editable
        ? html`<button type="button" data-action="secondary" aria-label=${`Edit ${store.name}`}
        @click=${() => context.navigate(storeHref(context.ingressPath, { kind: "edit", id: store.id }))}>Edit</button>`
        : nothing
    }
  </li>`;
}

export function directory(
  context: SectionContext,
  data: readonly Store[] | undefined,
  notice: TemplateResult,
  editable: boolean,
) {
  const admin = context.session.access.role === "admin";
  return storeCard(
    "Stores",
    admin ? "Admin" : "Workshop",
    html`
    <p class="quiet">${description(context)}</p>
    ${notice}
    ${data === undefined ? nothing : rows(context, data, admin && editable)}
    ${data === undefined ? nothing : footer(context, admin, editable, data.length > 0)}
  `,
  );
}

function rows(context: SectionContext, data: readonly Store[], editable: boolean) {
  if (!data.length)
    return html`<h3 class="settings-page-stores-empty">No stores yet</h3>
    <p class="quiet">You can keep recording spools and parts without one.</p>`;
  return html`<ul class="settings-page-stores-list">${repeat(
    data,
    (store) => store.id,
    (store) => storeRow(context, store, editable),
  )}</ul>`;
}

function footer(context: SectionContext, admin: boolean, editable: boolean, hasRows: boolean) {
  if (!admin) return html`<p class="quiet" data-state="read-only">Only an Admin can change stores.</p>`;
  if (!editable) return nothing;
  return html`<div><button type="button" data-action=${hasRows ? "secondary" : "primary"}
    @click=${() => context.navigate(storeHref(context.ingressPath, { kind: "add" }))}>Add store</button></div>`;
}

export function similarWarning(similar: Similar) {
  const { store, sameHomepage } = similar;
  const homepage = homepageUrl(store.homepage);
  return html`<div class="settings-page-stores-similar" role="status" data-code="similar_store">
    <p class="settings-page-stores-similar-text">${store.name} is already saved.</p>
    <p class="settings-page-stores-similar-text quiet">${sameHomepage && homepage ? `Both use ${homepage.hostname}.` : "The store names are similar."}
      If this is a different store, add it as well.</p>
  </div>`;
}

export function writeError(code: WriteError | undefined) {
  return code
    ? html`<p class="settings-page-stores-error" role="alert" data-code=${code}>${messages[code]}</p>`
    : nothing;
}
