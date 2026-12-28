import { html, nothing, svg } from "lit";
import type { DrawStore } from "../../open/drawing";
import type { Shown } from "../../open/worker-side";
import { namesOf } from "../../select/names";
import { type Model, type Parts, type Picked, wholeBody } from "../../select/parts";
import type { Selection } from "../../select/selection";
import { shiftActivate } from "./activation";
import "./bodies.css";

const cube = svg`<path d="M2.5 5.25 9 9m0 0 6.5-3.75M9 9v7.5M15.75 6A1.5 1.5 0 0 0 15 4.7l-5.25-3a1.5 1.5 0 0 0-1.5 0L3 4.7A1.5 1.5 0 0 0 2.25 6v6A1.5 1.5 0 0 0 3 13.3l5.25 3a1.5 1.5 0 0 0 1.5 0l5.25-3A1.5 1.5 0 0 0 15.75 12Z" />`;

const eye = svg`<path d="M1.5 9c3-5.5 12-5.5 15 0-3 5.5-12 5.5-15 0Zm5 0c0-3.3 5-3.3 5 0s-5 3.3-5 0Z" />`;

const crossed = svg`<path d="m3 2.5 12 13" />`;

const fold = svg`<path d="M6.75 13.5L11.25 9L6.75 4.5" />`;

/** The bodies of the model in view, by the names the design gives them. */
export function namedBodies({ state: { design }, view }: Shown, ids = view?.bodies ?? []) {
  const names = new Map(design.bodies.map(({ id, name }) => [id, name]));
  return ids.map((id, at) => ({ id, name: names.get(id) ?? `Body ${at + 1}` }));
}

/** Which bodies are left out of the view, in a few words. */
export function hiddenNote(shown: Shown, drawing: DrawStore, ids?: readonly string[]) {
  const [first, ...others] = namedBodies(shown, ids).filter(({ id }) => drawing.isHidden(id));
  if (!first) return "";
  return others.length ? `${others.length + 1} bodies are hidden` : `${first.name} is hidden`;
}

interface TreeOptions {
  readonly changed: () => void;
  readonly focus: (part: Picked | undefined) => void;
  readonly menu: (event: MouseEvent | KeyboardEvent, part: Picked) => void;
  readonly allows: (part: Picked) => boolean;
  /** True when a tool handled the click instead of selecting the part. */
  readonly pick: (part: Picked) => boolean;
}

const facesToEdges = new WeakMap<Parts, readonly (readonly number[])[]>();

function edgesOf(parts: Parts) {
  const existing = facesToEdges.get(parts);
  if (existing) return existing;
  const edgesByFace = parts.topology.faces.map((): number[] => []);
  for (const [index, { faces }] of parts.topology.edges.entries()) {
    for (const at of faces) edgesByFace[at]?.push(index);
  }
  facesToEdges.set(parts, edgesByFace);
  return edgesByFace;
}

/** The two disclosure levels stay separate from what is selected. */
export class BodyTree {
  readonly #open = new Set<string>();

  constructor(private readonly options: TreeOptions) {}

  clear() {
    this.#open.clear();
  }

  #fold(key: string, name: string) {
    const open = this.#open.has(key);
    const toggle = () => {
      if (open) this.#open.delete(key);
      else this.#open.add(key);
      this.options.changed();
    };
    return html`
      <button type="button" class="cad-editor-disclose" aria-expanded=${open}
        aria-label=${`${open ? "Collapse" : "Expand"} ${name}`} @click=${toggle}>
        <svg class="cad-editor-glyph cad-editor-disclosure-icon" viewBox="0 0 18 18" aria-hidden="true">${fold}</svg>
      </button>`;
  }

  #choose(selection: Selection, part: Picked, name: string, hidden: boolean) {
    const picked = selection.has(part);
    const choose = (adds: boolean) => {
      if (this.options.pick(part)) return;
      selection.click(part, adds);
      this.options.changed();
    };
    const menu = (event: MouseEvent | KeyboardEvent) => this.options.menu(event, part);
    const key = (event: KeyboardEvent) => {
      if (!shiftActivate(event, () => choose(true))) menu(event);
    };
    const focus = ({ currentTarget }: FocusEvent) => {
      if (currentTarget instanceof Element && currentTarget.matches(":focus-visible")) this.options.focus(part);
    };
    return html`
      <button class="cad-editor-part" type="button" aria-pressed=${picked} ?data-row-focus=${part.kind !== "edge"}
        ?disabled=${hidden || !selection.allows(part.kind) || !this.options.allows(part)}
        @click=${(event: MouseEvent) => choose(event.shiftKey)} @contextmenu=${menu} @keydown=${key}
        @focus=${focus} @blur=${this.#blur}>
        ${part.kind === "body" ? html`<svg class="cad-editor-glyph" viewBox="0 0 18 18" aria-hidden="true">${cube}</svg>` : nothing}
        <span class="cad-editor-row-name">${name}</span>
      </button>`;
  }

  #blur = () => this.options.focus(undefined);

  #faces({ id, parts, isHidden }: Model, selection: Selection) {
    if (!parts) return nothing;
    const { face, edge } = namesOf(parts);
    return html`<ul class="cad-editor-parts">
      ${edgesOf(parts).map((edges, index) => {
        const key = `${id}:face:${index}`;
        const name = face[index] ?? "";
        return html`<li>
          <div class="cad-editor-tree-row">
            ${edges.length ? this.#fold(key, name) : nothing}
            ${this.#choose(selection, { body: id, kind: "face", index }, name, isHidden)}
          </div>
          ${
            this.#open.has(key)
              ? html`<ul class="cad-editor-parts">${edges.map(
                  (at) => html`<li>
                  ${this.#choose(selection, { body: id, kind: "edge", index: at }, edge[at] ?? "", isHidden)}
                </li>`,
                )}</ul>`
              : nothing
          }
        </li>`;
      })}
    </ul>`;
  }

  #eye(drawing: DrawStore, id: string, name: string, isHidden: boolean) {
    const toggle = () => {
      drawing.setHidden(id, !isHidden);
      this.options.changed();
    };
    return html`<button type="button" class="cad-editor-eye" aria-label=${`${isHidden ? "Show" : "Hide"} ${name}`}
      title=${isHidden ? "Show" : "Hide"} @click=${toggle}>
      <svg class="cad-editor-glyph" viewBox="0 0 18 18" aria-hidden="true">${eye}${isHidden ? crossed : nothing}</svg>
    </button>`;
  }

  #body(drawing: DrawStore, id: string, name: string, model: Model | undefined) {
    const isHidden = drawing.isHidden(id);
    return html`<li class="cad-editor-body" ?data-hidden=${isHidden}>
        <div class="cad-editor-tree-row">
          ${model?.parts?.topology.faces.length ? this.#fold(id, name) : nothing}
          ${
            model?.parts
              ? this.#choose(drawing.selection, wholeBody(id), name, isHidden)
              : html`<span class="cad-editor-body-name"><svg class="cad-editor-glyph" viewBox="0 0 18 18" aria-hidden="true">${cube}</svg>${name}</span>`
          }
          ${isHidden ? html`<span class="cad-editor-detail cad-editor-hidden">Hidden</span>` : nothing}
          ${model ? this.#eye(drawing, id, name, isHidden) : nothing}
        </div>
        ${model && this.#open.has(id) ? this.#faces(model, drawing.selection) : nothing}
      </li>`;
  }

  rows(shown: Shown, drawing: DrawStore, ids?: readonly string[]) {
    const models = new Map(drawing.selection.models.map((model) => [model.id, model]));
    return namedBodies(shown, ids).map(({ id, name }) => this.#body(drawing, id, name, models.get(id)));
  }
}
