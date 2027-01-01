import { html, nothing } from "lit";
import type { Panels } from "./panels";
import { ProcessDialog } from "./process-dialog";
import { formatValue, type ProcessField, type Review, resolveField, type Scope, searchFields } from "./process-fields";
import "./process-view.css";

interface Content {
  readonly review: Review;
  readonly fields: readonly ProcessField[];
  readonly readOnly: boolean;
  readonly number: number;
}

export class ProcessView {
  readonly #dialog: ProcessDialog;
  #scope: Scope = "global";
  #query = "";
  #group = "";
  #focus: string | undefined;
  #error = "";

  constructor(
    private readonly host: HTMLElement,
    private readonly panels: Panels,
    private readonly update: () => void,
  ) {
    this.#dialog = new ProcessDialog(host);
  }

  close() {
    this.#dialog.close();
    this.#error = "";
  }

  updated() {
    if (this.#focus === undefined) return;
    const buttons = this.host.querySelectorAll<HTMLButtonElement>("[data-process-field]");
    const button = Array.from(buttons).find((item) => item.dataset["processField"] === this.#focus);
    if (!button) return;
    this.#focus = undefined;
    button.focus();
    button.scrollIntoView?.({ block: "nearest" });
  }

  #reveal(item: ProcessField) {
    this.#query = "";
    this.#group = item.group;
    this.#focus = item.field.rule.key;
    if (!item.shortcut) this.panels.resize("full");
    this.update();
  }

  #scopeButton(scope: Scope, text: string, count: number) {
    return html`<button type="button" class="chip slicer-page-group" aria-label=${text} aria-pressed=${scope === this.#scope}
      @click=${() => {
        this.#error = "";
        this.#scope = scope;
        this.update();
      }}>${text}${count ? ` · ${count}` : ""}</button>`;
  }

  #search() {
    const search = (query: string) => {
      this.#query = query;
      this.update();
    };
    const clear = () => {
      search("");
      this.host.querySelector<HTMLInputElement>("[data-process-search]")?.focus();
    };
    return html`<input type="search" class="text-field slicer-page-search-field" ?data-full=${this.panels.height === "full"} data-process-search aria-label="Search settings"
      placeholder="Search settings" .value=${this.#query}
      @input=${(event: Event) => {
        if (event.currentTarget instanceof HTMLInputElement) search(event.currentTarget.value);
      }}
      @keydown=${(event: KeyboardEvent) => {
        if (event.key !== "Escape" || !this.#query) return;
        event.preventDefault();
        clear();
      }}>
      ${this.#query ? html`<button type="button" class="chip" @click=${clear}>Clear search</button>` : nothing}`;
  }

  #results({ fields, review }: Content) {
    const matches = searchFields(fields, this.#query);
    if (!matches.length)
      return html`<p role="status" data-no-settings>No settings found. Try another name or clear search.</p>`;
    return html`<div class="slicer-page-matches" ?data-full=${this.panels.height === "full"}>${matches.map((item) => {
      const state = resolveField(review, this.#scope, item);
      return html`<button type="button" aria-label=${item.label} class="slicer-page-menu-row"
        @click=${() => this.#reveal(item)}>${item.label}
        <span class="slicer-page-caption">${item.group}${item.shortcut ? "" : " · Full"}${state.status === "refused" ? " · Unavailable" : ""}</span>
      </button>`;
    })}</div>`;
  }

  #blocked(item: ProcessField, fields: readonly ProcessField[]) {
    const requires = item.field.rule.requires;
    const controller = fields.find(({ field }) => field.rule.key === requires?.key);
    return html`<div class="slicer-page-process-row">
      <span class="slicer-page-process-label">${item.label}</span>
      ${
        controller && requires
          ? html`<button type="button" class="slicer-page-dependency" data-process-field=${item.field.rule.key}
        @click=${() => this.#reveal(controller)}>Requires ${controller.label}: ${formatValue({ mode: "explicit", value: requires.equals, unit: null })}</button>`
          : html`<span tabindex="-1" data-process-field=${item.field.rule.key}>Unavailable</span>`
      }
    </div>`;
  }

  #row(item: ProcessField, content: Content) {
    const { review, fields, readOnly } = content;
    const scope = this.#scope;
    const answer = resolveField(review, scope, item);
    if (answer.status === "refused") return this.#blocked(item, fields);
    const key = item.field.rule.key;
    const source = answer.effective?.source ?? "profile";
    const effective = answer.effective?.value;
    const own = source === scope;
    const reset = async () => {
      this.#focus = key;
      const changed = await review.change(scope, key, null).catch(() => undefined);
      if (changed?.status !== "changed" && review.current()) {
        this.#error = "Couldn’t reset this setting. Check dependent values and try again.";
        this.update();
      }
    };
    const valueId = `process-value-${fields.indexOf(item)}`;
    return html`<div class="slicer-page-process-row">
      <span class="slicer-page-process-label">${item.label}${source !== "profile" ? html`<small class="slicer-page-process-source">${source === "global" ? "Global" : "Plate"}</small>` : nothing}</span>
      <button type="button" class="slicer-page-process-value" data-process-field=${key} aria-label=${item.label}
        aria-describedby=${valueId} title=${item.help ?? item.label} aria-haspopup="dialog" ?disabled=${readOnly}
        @click=${(event: Event) => {
          this.#focus = key;
          this.#dialog.open({ item, review, scope, source, effective }, event);
        }}><span id=${valueId}>${formatValue(effective)}</span></button>
      ${own && !readOnly ? html`<button type="button" class="chip" aria-label=${`Reset ${item.label}`} @click=${reset}>Reset</button>` : nothing}
    </div>`;
  }

  #groups(content: Content, full: boolean) {
    const fields = content.fields.filter(({ shortcut }) => shortcut || full);
    const groups = [...new Set(fields.map(({ group }) => group))];
    if (!groups.length) return html`<p class="slicer-page-caption">Open Full to see available settings.</p>`;
    const selected = groups.includes(this.#group) ? this.#group : groups[0];
    const menu = groups.map(
      (group) => html`<button type="button" class="slicer-page-group ${full ? "slicer-page-menu-row" : "chip"}"
      aria-pressed=${group === selected} @click=${() => {
        this.#group = group;
        if (full) this.#focus = fields.find((item) => item.group === group)?.field.rule.key;
        this.update();
      }}>${group}</button>`,
    );
    return html`<nav aria-label="Print settings categories" class="slicer-page-groups" ?data-full=${full}>${menu}</nav>
      <div class="slicer-page-sections" ?data-full=${full}>${groups.map(
        (group) => html`
        <section class="slicer-page-section" ?data-full=${full} ?data-active=${group === selected}><h3 class="slicer-page-name slicer-page-group-title" ?data-full=${full}>${group}</h3>
          ${fields.filter((item) => item.group === group).map((item) => this.#row(item, content))}
        </section>`,
      )}
      </div>`;
  }

  render(content: Content) {
    const { review, fields, number } = content;
    const full = this.panels.height === "full";
    const count = (scope: Scope) =>
      fields.filter((field) => {
        const result = resolveField(review, scope, field);
        return result.status === "ready" && result.effective?.source === scope;
      }).length;
    return html`<div class="slicer-page-scope-bar">
      <span class="slicer-page-caption">Edit</span>
      ${this.#scopeButton("global", "Global", count("global"))}
      ${this.#scopeButton("plate", `Plate ${number}`, count("plate"))}
      <span class="slicer-page-caption">${this.#scope === "global" ? "Global keeps plate exceptions" : "Inherits Global unless changed"}</span>
      ${full ? nothing : this.#search()}
    </div>
    ${this.#error ? html`<p role="alert">${this.#error}</p>` : nothing}
    <div class="slicer-page-settings-browser" ?data-full=${full}>
      ${full ? html`<div class="slicer-page-search">${this.#search()}</div>` : nothing}
      ${this.#query ? this.#results(content) : this.#groups(content, full)}
    </div>`;
  }
}
