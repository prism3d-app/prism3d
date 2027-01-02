import type { BrowserRuntime } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { type EngineChoices, watchBrowserEngines } from "../../availability/preferences";
import type { EditorPlateId } from "../../open/editor-document";
import { selectionKey } from "../../open/editor-plan";
import type { OpenModel } from "../../open/open-model";
import { reviewDraft } from "../../settings/draft-process";
import { reviewProcess } from "../../settings/process";
import { BrowserSlice } from "./browser-slice";
import type { Panels } from "./panels";
import { type ProcessCatalog, type ProcessField, processFields, type Review } from "./process-fields";
import type { Selection } from "./process-scope";
import { ProcessView } from "./process-view";
import { ProfilePicker } from "./profile-picker";

type State =
  | { readonly status: "idle" | "loading" }
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "ready"; readonly review: Review; readonly fields: readonly ProcessField[] };

function explanation(reason: string) {
  if (reason === "disabled") return "Enable the saved engine in Settings → Slicer, then retry.";
  if (reason === "settings" || reason === "dependency")
    return "Check the saved settings and their dependencies. The original values are unchanged.";
  if (reason === "outside-volume") return "Move the parts inside the build volume, then retry.";
  if (reason === "qualification") return "No print settings are verified for this build. Saved changes are preserved.";
  return "The saved browser profile isn’t available for this plate. Check Settings → Slicer and retry.";
}

/** One explicit inspection per visit. Never load a profile while merely opening a model. */
export class ProcessPanel {
  readonly #view: ProcessView;
  readonly profiles: ProfilePicker;
  readonly #slice: BrowserSlice;
  #inspecting = false;
  #id: EditorPlateId | undefined;
  #stamp: object | undefined;
  #watch: ReturnType<typeof watchBrowserEngines> | undefined;
  #choices: EngineChoices | undefined;
  #pending: AbortController | undefined;
  #state: State = { status: "idle" };
  #catalog: ProcessCatalog | undefined;
  #draft: ReturnType<typeof reviewDraft>;
  #pinned = false;

  constructor(
    host: HTMLElement,
    private readonly runtime: BrowserRuntime,
    private readonly model: OpenModel,
    private readonly catalogs: readonly ProcessCatalog[],
    panels: Panels,
    private readonly update: () => void,
  ) {
    this.#view = new ProcessView(host, panels, update);
    this.#slice = new BrowserSlice(model, update);
    this.profiles = new ProfilePicker(host, model, update, () => this.#watch?.retry());
    void this.profiles.load(runtime, catalogs, () => this.#subscribe());
  }

  sync(id: EditorPlateId | undefined) {
    if (this.#stamp === this.model.editStamp && id === this.#id) return;
    this.#stamp = this.model.editStamp;
    const selection = (id && this.model.plans.read(id)?.selection) ?? null;
    this.profiles.sync(id, selection);
    this.#pinned = !!selection;
    this.#draft = id ? reviewDraft(this.model, id) : undefined;
    if (!selection) this.#view.close();
    const catalog = selection
      ? this.catalogs.find((entry) => selectionKey(entry.selection) === selectionKey(selection))
      : undefined;
    this.#syncCatalog(id, catalog);
  }

  #syncCatalog(id: EditorPlateId | undefined, catalog: ProcessCatalog | undefined) {
    if (catalog !== this.#catalog) {
      this.#view.scope.sync(undefined);
      // Following the active plate is not permission to inspect a different saved build.
      if (id !== this.#id) this.#inspecting = false;
    }
    this.#id = id;
    this.#catalog = catalog;
    if (this.#watch) this.#refresh();
  }

  get pinned() {
    return this.#pinned;
  }

  updated() {
    this.profiles.updated();
    if (this.#draft || this.#state.status === "ready") this.#view.updated();
  }

  close() {
    this.#slice.close();
    this.profiles.close();
    this.#watch?.unsubscribe();
    this.#watch = undefined;
    this.#pending?.abort();
    this.#view.close();
  }

  #start = () => {
    this.#inspecting = true;
    if (this.#watch) {
      if (this.#choices?.status === "unavailable") this.#watch.retry();
      else this.#refresh();
      return;
    }
    this.#subscribe();
  };

  #subscribe() {
    if (this.#watch) return;
    this.#watch = watchBrowserEngines(this.runtime, (choices) => {
      // A refreshed preference is not a request to load the newly enabled profile.
      if (this.#choices?.status === "ready") this.#inspecting = false;
      this.#choices = choices;
      this.profiles.receive(choices);
      this.#refresh();
    });
  }

  #publish(state: State) {
    this.#state = state;
    this.update();
  }

  #refresh() {
    this.#pending?.abort();
    this.#view.close();
    const id = this.#id;
    const choices = this.#choices;
    const catalog = this.#catalog;
    if (!this.#inspecting || !id || !catalog || !choices || this.profiles.blocked)
      return this.#publish({ status: "idle" });
    this.#inspect(id, choices, catalog);
  }

  #inspect(id: EditorPlateId, choices: EngineChoices, catalog: ProcessCatalog) {
    this.#publish({ status: "loading" });
    if (choices.status === "loading") return;
    const operation = new AbortController();
    this.#pending = operation;
    void reviewProcess(this.model, id, choices, operation.signal, catalog)
      .then((result) => {
        if (operation.signal.aborted) return;
        if (result.status === "refused") return this.#publish(result);
        this.#ready(result, catalog);
      })
      .catch(() => {
        if (!operation.signal.aborted) this.#publish({ status: "refused", reason: "unavailable" });
      });
  }

  #ready(review: Review, catalog: ProcessCatalog) {
    const fields = processFields(review, catalog);
    if (!fields.length) return this.#publish({ status: "refused", reason: "qualification" });
    this.#publish({ status: "ready", review, fields });
  }

  sliceAction(volumeBlocked: boolean) {
    const id = this.#id;
    if (!id || (!this.#pinned && !this.#slice.busy)) return;
    const choices = () => (id === this.#id && this.profiles.usable ? this.#choices : undefined);
    return this.#slice.action(id, volumeBlocked || !choices(), choices);
  }

  controls(number: number, readOnly: boolean, selection: Selection) {
    const draft = this.#draft;
    return {
      bar: draft
        ? html`<span class="slicer-page-caption">Global profile</span>
        <strong>${draft.profile.name}</strong>
        <span class="slicer-page-caption">Bambu Lab · Generic ${draft.profile.base.match.materialId.toUpperCase()} ·
          ${draft.profile.base.reference.split("@")[0]?.split(":").at(-1)}</span>`
        : this.profiles.bar(),
      offline: !!draft,
      status: this.#id ? this.#slice.status(this.#id) : nothing,
      content: this.#render(number, readOnly, selection),
    };
  }

  #render(number: number, readOnly: boolean, selection: Selection) {
    this.#view.scope.sync(selection);
    const review = this.#draft;
    if (review?.current())
      return this.#view.render({ review, fields: processFields(review), number, readOnly, selection });
    if (!this.#pinned) return nothing;
    if (this.profiles.blocked)
      return html`<p class="slicer-page-caption" role="status">The saved browser profile isn’t available for this setup. Your edits are kept.</p>`;
    const state = this.#state;
    if (!this.#catalog)
      return html`<p class="slicer-page-caption" data-error="qualification">${explanation("qualification")}</p>`;
    if (state.status === "loading") return html`<p role="status">Checking print settings…</p>`;
    if (state.status === "ready" && state.review.current())
      return this.#view.render({ ...state, number, readOnly, selection });
    return this.#action(state);
  }

  #action(state: State) {
    const reason = state.status === "refused" ? state.reason : "stale";
    return html`<div class="slicer-page-scope-bar">
      ${state.status === "idle" ? nothing : html`<span role="status" data-error=${reason}>${explanation(reason)}</span>`}
      <button type="button" class="chip" @click=${this.#start}>${state.status === "idle" ? "Review print settings" : "Retry"}</button>
    </div>`;
  }
}
