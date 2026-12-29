import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing, type PropertyValues } from "lit";
import { newId } from "../../../../../../shared/web/src/new-id";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import { LocalSettingsSection, type SectionSession, SettingsReadError } from "../sign-in/session";
import { type StoreId, type StoreView, storeHref, storeList } from "./address";
import { changeStores, type Store, stores, type Write } from "./api";
import { archive, blocked, type Draft, type EditorActions, editor, type SaveState } from "./editor";
import { directory, storeCard } from "./view";
import "./stores.css";

export class SettingsStores extends LocalSettingsSection {
  static override properties = { ...LocalSettingsSection.properties, view: { attribute: false } };
  declare view: StoreView;

  private readonly directory = new ResourceController<readonly Store[]>(this);
  private lease: SectionSession | undefined;
  private draft: Draft | undefined;
  private state: SaveState = { kind: "idle" };

  protected override willUpdate(changes: PropertyValues<this>) {
    const lease = this.sectionSession();
    if (lease?.session !== this.lease?.session || lease?.runtime !== this.lease?.runtime) {
      this.lease = lease;
      this.draft = undefined;
      this.state = { kind: "idle" };
      this.directory.use(lease?.runtime, lease ? stores : undefined);
    }
    if (changes.has("view")) this.changeView(changes.get("view"));
    this.prepareDraft();
  }

  private changeView(previous: StoreView | undefined) {
    const { view } = this;
    if (previous?.kind === view.kind && idOf(previous) === idOf(view)) return;
    this.state = { kind: "idle" };
    if (!(previous && idOf(previous) && idOf(previous) === idOf(view))) this.draft = undefined;
  }

  private prepareDraft() {
    if (!this.admin || this.draft) return;
    if (this.view.kind === "add") this.draft = { id: newId(), name: "", homepage: "" };
    const store = this.selected;
    if (store) this.draft = { ...store, homepage: store.homepage ?? "" };
  }

  override disconnectedCallback() {
    this.lease = undefined;
    this.draft = undefined;
    this.state = { kind: "idle" };
    this.directory.use(undefined, undefined);
    super.disconnectedCallback();
  }

  protected override updated(changes: PropertyValues<this>) {
    if (changes.has("view")) this.querySelector<HTMLElement>("#stores-directory")?.focus();
  }

  private get admin() {
    return this.settings?.session.access.role === "admin" && this.isCurrent(this.lease);
  }

  private get selected() {
    const value = this.directory.value;
    return value?.status === "ready" ? value.data.find((store) => store.id === idOf(this.view)) : undefined;
  }

  private go(view: StoreView) {
    const settings = this.settings;
    if (settings) settings.navigate(storeHref(settings.ingressPath, view));
  }

  private readonly actions: EditorActions = {
    back: () => this.go(storeList),
    archive: () => this.showSelected("archive"),
    edit: () => this.showSelected("edit"),
    save: () => this.save(),
    separate: (id) => this.save(id),
    input: (key, event) => {
      if (!(event.target instanceof HTMLInputElement) || !this.draft || this.state.kind === "saving") return;
      this.draft = { ...this.draft, [key]: event.target.value };
      if (!blocked(this.state)) this.state = { kind: "idle" };
      this.requestUpdate();
    },
  };

  private showSelected(kind: "archive" | "edit") {
    const id = idOf(this.view);
    if (id) this.go({ kind, id });
  }

  private save(separate: StoreId | null = null) {
    const { view, draft } = this;
    if (!draft) return;
    const fields = { name: draft.name, homepage: draft.homepage.trim() || null };
    switch (view.kind) {
      case "list":
        return;
      case "add":
        if (this.state.kind === "similar" && separate !== this.state.store.id) return;
        return void this.write({ kind: "add", id: draft.id, fields, separate_from: separate });
      case "edit":
        return void this.write({ kind: "edit", id: view.id, fields });
      case "archive":
        return void this.write({ kind: "archive", id: view.id });
      default: {
        const exhaustive: never = view;
        return exhaustive;
      }
    }
  }

  private async write(input: Write) {
    const lease = this.writableLease();
    if (!lease) return;
    const saving: SaveState = { kind: "saving" };
    this.state = saving;
    this.requestUpdate();
    const result = await lease.runtime.mutate(changeStores, input).catch(() => undefined);
    if (this.state !== saving || !this.isCurrent(lease)) return;
    if (result?.kind === "saved") return this.go(storeList);
    this.state =
      result?.kind === "similar"
        ? result
        : {
            kind: "error",
            code: result?.code ?? "save_failed",
            retry: () => void this.write(input),
          };
    this.requestUpdate();
  }

  private writableLease() {
    return this.admin && !blocked(this.state) && this.state.kind !== "saving" ? this.lease : undefined;
  }

  protected override render() {
    const { settings, view } = this;
    if (!settings || !this.isCurrent(this.lease)) return nothing;
    if (this.admin && view.kind !== "list" && !this.deniedRead()) return this.renderEditor();
    return this.renderList(settings);
  }

  private renderList(settings: SectionContext) {
    const value = this.directory.value;
    const notice = this.readNotice();
    if (this.deniedRead()) return directory(settings, undefined, notice, false);
    const data = value?.status === "ready" || value?.status === "failed" ? value.data : undefined;
    return directory(settings, data, notice, value?.status === "ready" && !value.refreshing);
  }

  private renderEditor() {
    const { view, state, draft } = this;
    if (view.kind === "add" && draft) return editor(false, draft, this.actions, state);
    const store = this.selected;
    if (store && draft)
      return view.kind === "archive" ? archive(store, this.actions, state) : editor(true, draft, this.actions, state);
    return storeCard(
      "Stores",
      "Admin",
      html`${this.readNotice()}
      ${this.directory.value?.status === "ready" ? html`<p role="status" data-code="store_changed">This store is no longer in the directory.</p>` : nothing}`,
    );
  }

  private deniedRead() {
    const value = this.directory.value;
    return (
      value?.status === "failed" && value.error instanceof SettingsReadError && [401, 403].includes(value.error.status)
    );
  }

  private readNotice() {
    const status = this.directory.value?.status;
    if (status !== "failed") return status === "ready" ? html`` : html`<p role="status">Loading stores…</p>`;
    if (this.deniedRead()) return html`<p role="alert" data-code="denied">Sign in again to view stores.</p>`;
    return html`<p role="alert" data-code="read_failed">Could not load stores. Saved results may be out of date.</p>
      <div><button type="button" data-action="secondary" @click=${() => this.directory.retry()}>Retry</button></div>`;
  }
}

const idOf = (view: StoreView) => ("id" in view ? view.id : null);

customElements.define("settings-stores", SettingsStores);
