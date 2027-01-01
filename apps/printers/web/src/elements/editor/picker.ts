import { html, nothing, type TemplateResult } from "lit";
import { ref } from "lit/directives/ref.js";
import { repeat } from "lit/directives/repeat.js";

/** Items of one `group` stand together; those with none follow the groups, set apart. */
export type PickerItem = {
  id: string;
  title: string;
  detail?: string;
  art?: TemplateResult;
  group?: string | undefined;
};
type Options = {
  id: string;
  label: string;
  name?: string;
  hint?: string;
  items: readonly PickerItem[];
  value?: string | undefined;
  disabled?: boolean;
  choose(id: string): void;
};

type Run = { group: string | undefined; items: { item: PickerItem; at: number }[] };

function runs(items: readonly PickerItem[]) {
  const all: Run[] = [];
  items.forEach((item, at) => {
    const last = all.at(-1);
    if (last && last.group === item.group) last.items.push({ item, at });
    else all.push({ group: item.group, items: [{ item, at }] });
  });
  return all;
}

/** Keeps the option the keyboard is on in a list that scrolls, once it is in the page. */
function reveal(element?: Element) {
  if (element) queueMicrotask(() => element.scrollIntoView?.({ block: "nearest" }));
}

/** A select-only listbox; focus stays on the field while its active option is announced. */
export class Picker {
  private cursor: number | undefined;

  constructor(private readonly update: () => void) {}

  reset() {
    this.cursor = undefined;
  }

  private show(index: number) {
    this.cursor = index;
    this.update();
  }

  private close() {
    if (this.cursor === undefined) return;
    this.reset();
    this.update();
  }

  private pick(options: Options, at: number, button: HTMLElement | null) {
    const item = options.items[at];
    if (item) options.choose(item.id);
    this.close();
    button?.focus();
  }

  private key(event: KeyboardEvent, options: Options, current: number) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const { length } = options.items;
      const step = event.key === "ArrowDown" ? 1 : -1;
      this.show(this.cursor === undefined ? current : (this.cursor + step + length) % length);
    } else if (this.cursor !== undefined) {
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        this.close();
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        this.pick(options, this.cursor, event.currentTarget instanceof HTMLElement ? event.currentTarget : null);
      }
    }
  }

  private list(options: Options, selected: string, cursor: number) {
    const { id, items } = options;
    const grouped = runs(items);
    // One group needs no heading.
    const headed = grouped.filter((run) => run.group).length > 1;
    const option = ({ item, at }: Run["items"][number]) => html`<div role="option" id=${`${id}-option-${at}`}
      class=${`printers-editor-option${cursor === at ? " pe-cursor" : ""}`} ${ref(cursor === at ? reveal : undefined)}
      aria-selected=${item.id === selected ? "true" : "false"} @mousedown=${(event: MouseEvent) => event.preventDefault()}
      @click=${(event: MouseEvent) => {
        const target = event.currentTarget;
        this.pick(options, at, target instanceof HTMLElement ? target.ownerDocument.getElementById(id) : null);
      }}>
      ${item.art}<span class="printers-editor-option-text">
        <strong class="printers-editor-option-name">${item.title}</strong>
        ${item.detail ? html`<small class="printers-editor-option-detail">${item.detail}</small>` : nothing}
      </span>
    </div>`;
    return repeat(
      grouped,
      (run) => run.items[0]?.item.id,
      (run, index) => {
        const rows = repeat(run.items, ({ item }) => item.id, option);
        if (!run.group)
          return html`${index ? html`<div class="printers-editor-pick-rule" role="presentation"></div>` : nothing}${rows}`;
        if (!headed) return rows;
        const heading = `${id}-group-${index}`;
        return html`<div role="group" aria-labelledby=${heading}>
          <div class="printers-editor-pick-group" role="presentation" id=${heading}>${run.group}</div>${rows}
        </div>`;
      },
    );
  }

  render(options: Options) {
    const { id, name, label, hint, items, value, disabled } = options;
    const current = Math.max(
      0,
      items.findIndex((item) => item.id === value),
    );
    const item = items[current];
    if (!item) return nothing;
    const cursor = this.cursor === undefined ? undefined : Math.min(items.length - 1, this.cursor);
    const open = cursor !== undefined && !disabled;
    return html`<div class="printers-editor-picker" @focusout=${(event: FocusEvent) => {
      const { currentTarget, relatedTarget } = event;
      if (
        currentTarget instanceof HTMLElement &&
        !currentTarget.contains(relatedTarget instanceof Node ? relatedTarget : null)
      )
        this.close();
    }}>
      <span id=${`${id}-label`}>${label}</span>
      ${name ? html`<input type="hidden" name=${name} value=${item.id}>` : nothing}
      <button type="button" role="combobox" class="printers-editor-pick" id=${id}
        aria-labelledby=${`${id}-label`} aria-haspopup="listbox" aria-expanded=${open ? "true" : "false"}
        aria-controls=${open ? `${id}-list` : nothing} aria-describedby=${hint ? `${id}-hint` : nothing}
        aria-activedescendant=${open ? `${id}-option-${cursor}` : nothing} ?disabled=${disabled}
        @click=${() => (open ? this.close() : this.show(current))}
        @keydown=${(event: KeyboardEvent) => this.key(event, options, current)}>
        ${item.art}<span class="printers-editor-picker-caption">${item.title}</span>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"></path>
        </svg>
      </button>
      ${
        open
          ? html`<div id=${`${id}-list`} role="listbox" aria-labelledby=${`${id}-label`} class="printers-editor-pick-list">
        ${this.list(options, item.id, cursor)}
      </div>`
          : nothing
      }
      ${hint ? html`<span class="printers-editor-hint" id=${`${id}-hint`}>${hint}</span>` : nothing}
    </div>`;
  }
}
