import { html, nothing } from "lit";
import type { Panels } from "./panels";
import { ProcessDialog } from "./process-dialog";
import { formatValue, type ProcessField, type Review, resolveField, searchFields } from "./process-fields";
import { inherited, ownsValue, ProcessScope, type ProcessTarget, partNotice, type Selection } from "./process-scope";
import "./process-view.css";

interface Content {
  readonly review: Review;
  readonly fields: readonly ProcessField[];
  readonly readOnly: boolean;
  readonly number: number;
  readonly selection: Selection;
}

interface Active {
  readonly target: ProcessTarget;
  readonly readOnly: boolean;
  readonly review: Review;
}

function sourceNote(target: ProcessTarget, item: ProcessField, source: string, id: string) {
  if (target.scope !== "part") {
    if (source === "profile") return nothing;
    return html`<small class="slicer-page-process-source" id=${id}>${source === "global" ? "Global" : "Plate"}</small>`;
  }
  const region = target.hasRegionOverride?.(item.field.rule.key);
  return html`<small class="slicer-page-process-source" data-local id=${id} ?data-region-override=${region}>
    ${ownsValue(target, source) ? "Part override · " : "Follows "}<span data-inherited>${inherited(target, item)}</span>
    ${region ? " · Region overrides still apply" : nothing}
  </small>`;
}

function explanation(scope: ProcessTarget["scope"]) {
  if (scope === "part") return "Only this part · Reset follows the plate";
  return scope === "global" ? "Global keeps plate exceptions" : "Inherits Global unless changed";
}

export class ProcessView {
  readonly #dialog: ProcessDialog;
  readonly scope = new ProcessScope();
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

  #scopeButton(target: ProcessTarget, active: ProcessTarget, selection: Selection) {
    const { scope, title, fields, values } = target;
    const count = fields.filter((item) => {
      const result = resolveField(values, item);
      return result.status === "ready" && ownsValue(target, result.effective?.source);
    }).length;
    const label = scope === "part" ? `Edit part: ${title}` : title;
    return html`<button type="button" class="chip slicer-page-group" aria-label=${label} aria-pressed=${target === active}
      title=${label} data-scope=${scope}
      @click=${() => {
        this.#error = "";
        this.scope.select(scope, selection);
        this.update();
      }}><bdi class="slicer-page-scope-title">${title}</bdi>${count ? ` · ${count}` : ""}</button>`;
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

  #results({ target }: Active) {
    const matches = searchFields(target.fields, this.#query);
    if (!matches.length)
      return html`<p role="status" data-no-settings>No settings found. Try another name or clear search.</p>`;
    return html`<div class="slicer-page-matches" ?data-full=${this.panels.height === "full"}>${matches.map((item) => {
      const state = resolveField(target.values, item);
      return html`<button type="button" aria-label=${item.label} class="slicer-page-menu-row"
        @click=${() => this.#reveal(item)}>${item.label}
        <span class="slicer-page-caption">${item.group}${item.shortcut ? "" : " · Full"}${state.status === "refused" ? " · Unavailable" : ""}</span>
      </button>`;
    })}</div>`;
  }

  #blocked(item: ProcessField, fields: readonly ProcessField[], review: Review) {
    const requires = item.field.rule.requires;
    const controller = fields.find(({ field }) => field.rule.key === requires?.key);
    const automatic = "profile" in review && item.field.binding?.automatic !== undefined;
    return html`<div class="slicer-page-process-row">
      <span class="slicer-page-process-label">${item.label}</span>
      ${
        controller && requires
          ? html`<button type="button" class="slicer-page-dependency" data-process-field=${item.field.rule.key}
        @click=${() => this.#reveal(controller)}>${automatic ? "Automatic · " : nothing}Requires ${controller.label}: ${formatValue({ mode: "explicit", value: requires.equals, unit: null })}</button>`
          : html`<span tabindex="-1" data-process-field=${item.field.rule.key}>Unavailable</span>`
      }
    </div>`;
  }

  async #reset({ review, target }: Active, key: string) {
    this.#focus = key;
    const changed = await target.change(key, null).catch(() => undefined);
    if (changed?.status !== "changed" && review.current()) {
      this.#error = "Couldn’t reset this setting. Check dependent values and try again.";
      this.update();
    }
  }

  #row(item: ProcessField, content: Active) {
    const { target, readOnly } = content;
    const { fields } = target;
    const answer = resolveField(target.values, item);
    if (answer.status === "refused") return this.#blocked(item, fields, content.review);
    const key = item.field.rule.key;
    const source = answer.effective?.source ?? "profile";
    const effective = answer.effective?.value;
    const own = ownsValue(target, source);
    const valueId = `process-value-${fields.indexOf(item)}`;
    const detail = sourceNote(target, item, source, `${valueId}-source`);
    const local = target.scope === "part";
    return html`<div class="slicer-page-process-row" ?data-local=${local}>
      <span class="slicer-page-process-label" ?data-local=${local}>${item.label}${local ? nothing : detail}</span>
      <button type="button" class="slicer-page-process-value" ?data-local=${local} data-process-field=${key} aria-label=${item.label}
        aria-describedby=${detail === nothing ? valueId : `${valueId} ${valueId}-source`} title=${item.help ?? item.label} aria-haspopup="dialog" ?disabled=${readOnly}
        @click=${(event: Event) => {
          this.#focus = key;
          this.#dialog.open({ item, target, source, effective }, event);
        }}><span id=${valueId}>${formatValue(effective)}</span></button>
      ${own && !readOnly ? html`<button type="button" class="chip" aria-label=${`Reset ${item.label}`} @click=${() => this.#reset(content, key)}>Reset</button>` : nothing}
      ${local ? detail : nothing}
    </div>`;
  }

  #groups(content: Active, full: boolean) {
    const fields = content.target.fields.filter(({ shortcut }) => shortcut || full);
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
    const { review, fields, number, selection, readOnly } = content;
    const full = this.panels.height === "full";
    const { global, plate, part, active, notice } = this.scope.targets(review, fields, number, selection);
    const shown = { target: active, review, readOnly };
    return html`<div class="slicer-page-scope-bar">
      <span class="slicer-page-caption">Edit</span>
      ${this.#scopeButton(global, active, selection)}
      ${this.#scopeButton(plate, active, selection)}
      ${part ? this.#scopeButton(part, active, selection) : nothing}
      <span class="slicer-page-caption">${explanation(active.scope)}</span>
      ${full ? nothing : this.#search()}
    </div>
    ${notice ? html`<p class="slicer-page-caption" role="status" data-part-settings-unavailable=${notice}>${partNotice(notice)}</p>` : nothing}
    ${this.#error ? html`<p role="alert">${this.#error}</p>` : nothing}
    <div class="slicer-page-settings-browser" ?data-full=${full}>
      ${full ? html`<div class="slicer-page-search">${this.#search()}</div>` : nothing}
      ${this.#query ? this.#results(shown) : this.#groups(shown, full)}
    </div>`;
  }
}
