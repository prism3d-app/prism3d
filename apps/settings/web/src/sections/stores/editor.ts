import { html, nothing } from "lit";
import { live } from "lit/directives/live.js";
import type { StoreId } from "./address";
import type { Similar, Store, WriteError } from "./api";
import { similarWarning, storeCard, writeError } from "./view";

export interface Draft {
  readonly id: StoreId;
  readonly name: string;
  readonly homepage: string;
}

export interface EditorActions {
  readonly back: () => void;
  readonly archive: () => void;
  readonly edit: () => void;
  readonly save: () => void;
  readonly separate: (similar: StoreId) => void;
  readonly input: (key: "name" | "homepage", event: Event) => void;
}

export type SaveState =
  | { readonly kind: "idle" | "saving" }
  | Similar
  | {
      readonly kind: "error";
      readonly code: WriteError;
      readonly retry: () => void;
    };

export function blocked(state: SaveState) {
  return state.kind === "error" && (state.code === "store_changed" || state.code === "denied");
}

function formButtons(edit: boolean, actions: EditorActions, state: SaveState) {
  if (state.kind === "similar") {
    const { store } = state;
    return html`<button type="button" data-action="primary" @click=${actions.back}>Use ${store.name}</button>
      <button type="button" data-action="secondary" @click=${() => actions.separate(store.id)}>Add as a separate store</button>
      <button type="button" data-action="text" @click=${actions.back}>Cancel</button>`;
  }
  const disabled = state.kind === "saving" || blocked(state);
  return html`<button type="submit" data-action="primary" ?disabled=${disabled}>${edit ? "Save changes" : "Add store"}</button>
    <button type="button" data-action="secondary" ?disabled=${state.kind === "saving"} @click=${actions.back}>Cancel</button>
    ${edit ? html`<button type="button" data-action="text" ?disabled=${disabled} @click=${actions.archive}>Archive store</button>` : nothing}`;
}

function feedback(state: SaveState) {
  if (state.kind === "saving") return html`<p role="status">Saving…</p>`;
  if (state.kind === "similar") return similarWarning(state);
  if (state.kind !== "error") return nothing;
  return html`${writeError(state.code)}
    ${state.code === "save_failed" ? html`<div><button type="button" data-action="secondary" @click=${state.retry}>Retry</button></div>` : nothing}`;
}

export function editor(edit: boolean, draft: Draft, actions: EditorActions, state: SaveState) {
  const busy = state.kind === "saving";
  const code = state.kind === "error" ? state.code : undefined;
  return storeCard(
    edit ? "Edit store" : "Add store",
    "Admin",
    html`
    <form @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      actions.save();
    }}>
      <label class="text-field">Name
        <input type="text" required .value=${live(draft.name)} ?disabled=${busy}
          aria-invalid=${code === "store_name_invalid"} @input=${(event: Event) => actions.input("name", event)}>
      </label>
      <label class="text-field">Homepage (optional)
        <input type="url" placeholder="https://example.com" .value=${live(draft.homepage)}
          ?disabled=${busy} aria-invalid=${code === "store_homepage_invalid"}
          aria-describedby="stores-homepage-hint" @input=${(event: Event) => actions.input("homepage", event)}>
      </label>
      <p class="hint" id="stores-homepage-hint">Prism3D saves the address. It doesn’t contact the store or need an account there.</p>
      ${feedback(state)}
      <div class="actions">${formButtons(edit, actions, state)}</div>
    </form>`,
  );
}

export function archive(store: Store, actions: EditorActions, state: SaveState) {
  const busy = state.kind === "saving";
  return storeCard(
    `Archive ${store.name}?`,
    "Admin",
    html`
    <p class="quiet">It leaves the list of stores.</p>
    <p class="quiet">Store names already written on spools and purchases stay as they are.</p>
    ${feedback(state)}
    <div class="actions">
      <button type="button" data-action="secondary" ?disabled=${busy || blocked(state)} @click=${actions.save}>Archive store</button>
      <button type="button" data-action="secondary" ?disabled=${busy} @click=${actions.edit}>Cancel</button>
    </div>`,
  );
}
