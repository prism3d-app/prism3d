import type { Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import {
  type Capability,
  capabilities,
  chosen,
  type Defaults,
  type EnginePreferences,
  type PreferenceSnapshot,
  selectEngine,
} from "../../engines/preferences";
import "./settings.css";

interface Visit {
  readonly session: Session;
  readonly preferences: EnginePreferences;
  readonly lifetime: AbortController;
  state: "loading" | "unavailable" | PreferenceSnapshot;
  saving: boolean;
  failedSave: Defaults | undefined;
}

function moveChoice(event: KeyboardEvent) {
  const direction = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (!direction || !(event.currentTarget instanceof HTMLElement) || !(event.target instanceof HTMLButtonElement))
    return;
  const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("li button:not(:disabled)"));
  const at = choices.indexOf(event.target);
  if (at < 0) return;
  event.preventDefault();
  choices[(at + direction + choices.length) % choices.length]?.focus();
}

class CadSettings extends LitElement {
  static override properties = { settings: { attribute: false }, preferences: { attribute: false } };
  declare settings: SectionContext | undefined;
  declare preferences: EnginePreferences | undefined;
  #visit: Visit | undefined;
  #picking: Capability | undefined;
  #opener: HTMLElement | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override disconnectedCallback() {
    this.#leave();
    super.disconnectedCallback();
  }

  protected override willUpdate() {
    const session = this.settings?.visible ? this.settings.session : undefined;
    const preferences = this.preferences;
    if (this.#visit?.session === session && this.#visit?.preferences === preferences) return;
    this.#leave();
    if (!session || !preferences) return;
    const visit: Visit = {
      session,
      preferences,
      lifetime: new AbortController(),
      state: "loading",
      saving: false,
      failedSave: undefined,
    };
    this.#visit = visit;
    void this.#read(visit);
  }

  #current(visit: Visit) {
    return (
      this.#visit === visit &&
      this.preferences === visit.preferences &&
      this.settings?.visible &&
      this.settings.session === visit.session
    );
  }

  #leave() {
    this.#visit?.lifetime.abort();
    this.#visit = undefined;
    this.#opener = undefined;
    this.#picking = undefined;
    this.querySelector("dialog")?.close();
  }

  async #read(visit: Visit) {
    visit.state = "loading";
    this.requestUpdate();
    const snapshot = await visit.preferences.read(visit.session, visit.lifetime.signal).catch(() => undefined);
    if (!this.#current(visit)) return;
    visit.state = snapshot ?? "unavailable";
    this.requestUpdate();
  }

  async #save(visit: Visit, value: Defaults) {
    if (!this.#current(visit) || visit.saving || typeof visit.state === "string") return;
    visit.saving = true;
    visit.failedSave = undefined;
    this.requestUpdate();
    const snapshot = await visit.preferences
      .save(visit.session, visit.state.revision, value, visit.lifetime.signal)
      .catch(() => undefined);
    if (!this.#current(visit)) return;
    visit.saving = false;
    if (snapshot) visit.state = snapshot;
    else visit.failedSave = value;
    this.requestUpdate();
  }

  #open(id: Capability, event: Event) {
    if (this.#visit?.saving || !(event.currentTarget instanceof HTMLElement)) return;
    this.#opener = event.currentTarget;
    this.#picking = id;
    this.requestUpdate();
  }

  #close = () => {
    this.#picking = undefined;
    this.querySelector("dialog")?.close();
    this.#opener?.focus();
    this.#opener = undefined;
    this.requestUpdate();
  };

  protected override updated() {
    const dialog = this.querySelector("dialog");
    if (!this.#picking || !dialog || dialog.open) return;
    dialog.showModal();
    dialog.querySelector("h2")?.focus();
  }

  #choose(visit: Visit, id: Capability, build: string) {
    if (typeof visit.state === "string") return;
    const next = selectEngine(visit.state, id, build);
    this.#close();
    if (next) void this.#save(visit, next);
  }

  #picker(visit: Visit, snapshot: PreferenceSnapshot) {
    const capability = capabilities.find(({ id }) => id === this.#picking);
    if (!capability) return nothing;
    const { id, label } = capability;
    return html`<dialog class="dialog cad-settings-picker" aria-labelledby="cad-engine-picker-heading"
      @cancel=${(event: Event) => {
        event.preventDefault();
        this.#close();
      }}>
      <div class="dialog-body">
        <h2 class="cad-settings-heading" id="cad-engine-picker-heading" tabindex="-1">${label}</h2>
        <p>Choose from engines approved for new designs.</p>
        <ul class="cad-settings-options" @keydown=${moveChoice}>
          ${snapshot.catalog[id].options.map(
            (option) => html`<li>
              <button type="button" class="cad-settings-option" data-action="secondary" ?disabled=${Boolean(option.unavailable)}
                aria-current=${chosen(snapshot, id)?.build === option.build ? "true" : "false"}
                @click=${() => this.#choose(visit, id, option.build)}>
                ${option.name} <span>${option.version}</span>
              </button>
              ${option.unavailable ? html`<p>${option.unavailable}</p>` : nothing}
            </li>`,
          )}
        </ul>
        <button type="button" data-action="secondary" @click=${this.#close}>Cancel</button>
      </div></dialog>`;
  }

  #controls(visit: Visit, snapshot: PreferenceSnapshot) {
    const { preferences } = snapshot;
    return html`
      <div class="cad-settings-modes" role="group" aria-label="Choose geometry engines">
        ${(["recommended", "custom"] as const).map(
          (mode) => html`<button type="button" class="link-chip" aria-pressed=${preferences.mode === mode}
            aria-disabled=${visit.saving}
            @click=${() => preferences.mode !== mode && void this.#save(visit, { ...preferences, mode })}
          >${mode === "recommended" ? "Recommended" : "Choose yourself"}</button>`,
        )}
      </div>
      <dl class="cad-settings-choices">
        ${capabilities.map((capability) => this.#choice(visit, snapshot, capability))}
      </dl>
      ${this.#saveError(visit)}
      ${this.#picker(visit, snapshot)}`;
  }

  #choice(visit: Visit, snapshot: PreferenceSnapshot, { id, label }: (typeof capabilities)[number]) {
    const item = chosen(snapshot, id);
    const name = item ? `${item.name} ${item.version}` : "Engine unavailable";
    const canChoose = snapshot.preferences.mode === "custom" && snapshot.catalog[id].options.length > 1;
    return html`<div class="cad-settings-row"><dt>${label}</dt><dd class="cad-settings-value">
      ${
        canChoose
          ? html`<button type="button" class="cad-settings-pick" data-action="secondary" aria-label=${`${label} engine: ${name}`}
            aria-disabled=${visit.saving} @click=${(event: Event) => this.#open(id, event)}>${name}</button>`
          : html`<span>${name}</span>`
      }
      ${item?.unavailable ? html`<small>${item.unavailable}</small>` : nothing}
    </dd></div>`;
  }

  #saveError(visit: Visit) {
    const attempted = visit.failedSave;
    if (!attempted) return nothing;
    return html`<p role="alert">Could not save. New designs still use your previous settings.
      <button type="button" data-action="secondary" @click=${() => void this.#save(visit, attempted)}>Try again</button></p>`;
  }

  protected override render() {
    const visit = this.#visit;
    if (!visit || !this.#current(visit)) return nothing;
    return html`<section class="settings-page-card cad-settings-card" aria-labelledby="cad-engine-heading">
      <header class="cad-settings-header">
        <h2 class="cad-settings-heading" id="cad-engine-heading">Geometry engines</h2><span>Your profile</span>
      </header>
      <p class="cad-settings-description">Used for new designs only. Saved designs keep their engines.</p>
      ${
        visit.state === "loading"
          ? html`<p role="status">Loading engines…</p>`
          : visit.state === "unavailable"
            ? html`<p role="alert">Could not load the engines.
            <button type="button" data-action="secondary" @click=${() => void this.#read(visit)}>Try again</button>
          </p>`
            : this.#controls(visit, visit.state)
      }
    </section>`;
  }
}

export { CadSettings as element };
