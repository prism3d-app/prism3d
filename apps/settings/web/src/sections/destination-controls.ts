import { html, nothing, type TemplateResult } from "lit";
import "./destination-controls.css";

/** Storage locations and notification destinations use the same Settings cards. */
export function card(title: string, content: TemplateResult, admin = true, more?: TemplateResult) {
  return html`<section class="settings-page-card" aria-label=${title} tabindex="-1">
    <header class="settings-page-heading-row">
      <h2 class="settings-page-card-title">${title}</h2>
      ${admin ? html`<span class="settings-page-scope">Admin</span>` : nothing}
      ${more ?? nothing}
    </header>
    ${content}
  </section>`;
}

interface RowView<T> {
  readonly prefix: string;
  readonly busy: boolean;
  readonly open: (screen: T, key: string) => void;
}

export function row<T>(view: RowView<T>, key: string, title: string, detail: string, next: T) {
  const description = `${view.prefix}-${encodeURIComponent(key)}`;
  return html`<button type="button" class="settings-page-destination-row" data-key=${key}
    aria-label=${title} aria-describedby=${description} ?disabled=${view.busy} @click=${() => view.open(next, key)}>
    ${rowContents(title, detail, description)}
  </button>`;
}

export function rowContents(title: string, detail: string, description?: string) {
  return html`<span>${title}</span><span id=${description ?? nothing} class="settings-page-destination-detail">${detail}</span>
    <span aria-hidden="true" class="settings-page-destination-arrow">›</span>`;
}

export function field(
  label: string,
  name: string,
  value = "",
  type: "password" | "url" | "text" = "text",
  optional = false,
) {
  return html`<label class="text-field">${label}
    <input name=${name} type=${type} .value=${value} spellcheck="false"
      autocomplete=${type === "password" ? "new-password" : "off"} ?required=${!optional} />
  </label>`;
}

export function clearKeys(root: HTMLElement) {
  for (const input of root.querySelectorAll<HTMLInputElement>("input[type=password]")) input.value = "";
}
