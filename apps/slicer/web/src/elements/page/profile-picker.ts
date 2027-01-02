import type { BrowserRuntime, BrowserSelection } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import type { EngineChoices } from "../../availability/preferences";
import { identify } from "../../local/selection";
import type { EditorPlateId } from "../../open/editor-document";
import { selectionKey } from "../../open/editor-plan";
import { canEditLibrary } from "../../open/library-editing";
import { openedInSession } from "../../open/model-reader";
import type { OpenModel } from "../../open/open-model";
import { type Axis, exact, type Option, optionName, optionsFor, type ProfileOffer } from "../../profiles/offers";
import { FilamentControls } from "./filament-controls";
import type { ProcessCatalog } from "./process-fields";
import { ProfileDialog } from "./profile-dialog";
import { control, reasonText, settingLink } from "./profile-options";
import { firstImport, ReopenProfile } from "./reopen-profile";
import "./profile-picker.css";

async function verified(catalog: ProcessCatalog): Promise<ProfileOffer | undefined> {
  if (!catalog.profile) return;
  const { profile, selection } = catalog;
  const result = await identify(profile.native);
  if (result.status !== "ready" || selectionKey(selection) !== selectionKey(result.selection)) return;
  if (profile.materials.length !== selection.slots) return;
  return { ...profile, fields: catalog.fields, native: result.native, selection: result.selection };
}

interface State {
  readonly options: readonly Option[];
  readonly current: Option | undefined;
  readonly problem: string | undefined;
}

function suggestedRows(options: readonly Option[], action: "preferred" | "source") {
  return options.filter((row) => !row.reason && (action === "preferred" ? row.suggested : row.source));
}

function problemFor({ options, problem }: State, suggested?: Option) {
  if (problem) return problem;
  if (suggested) return suggested.reason;
  if (options.every((row) => row.reason)) return options[0]?.reason;
  return undefined;
}

export class ProfilePicker {
  readonly materials: FilamentControls;
  readonly #dialog: ProfileDialog;
  readonly #reopen: ReopenProfile;
  #offers: readonly ProfileOffer[] = [];
  #choices: EngineChoices | undefined;
  #plate: EditorPlateId | undefined;
  #selected: BrowserSelection | null = null;
  #saved = "";
  #closed = false;

  constructor(
    host: HTMLElement,
    private readonly model: OpenModel,
    private readonly update: () => void,
    private readonly retry: () => void,
  ) {
    this.#reopen = new ReopenProfile(model);
    this.materials = new FilamentControls(host, model, () => this.#routing(), update);
    this.#dialog = new ProfileDialog(
      host,
      model,
      (name) => {
        this.#saved = name;
        update();
      },
      (plate) => {
        this.#reopen.verified(plate, model.plans.untilEdited(plate));
        update();
      },
    );
  }

  async load(runtime: BrowserRuntime, catalogs: readonly ProcessCatalog[], watch: () => void) {
    if (!runtime.apiBase("slicer") || !catalogs.some((catalog) => catalog.profile)) return;
    const offers = await Promise.all(catalogs.map((catalog) => verified(catalog).catch(() => undefined)));
    if (this.#closed) return;
    this.#offers = offers.filter((entry) => entry !== undefined);
    this.model.plans.routes.load(this.#offers);
    if (!this.#offers.length) return;
    watch();
    this.update();
  }

  close() {
    this.#closed = true;
    this.materials.close();
    this.#dialog.close();
  }

  sync(plate: EditorPlateId | undefined, selected: BrowserSelection | null) {
    this.materials.close();
    this.#dialog.close();
    this.#saved = "";
    this.#plate = plate;
    this.#selected = selected;
    this.#reopen.sync(plate, selected);
  }

  receive(choices: EngineChoices) {
    this.materials.close();
    this.#dialog.close();
    this.#reopen.reset();
    this.#choices = choices;
    this.#saved = "";
  }

  #availability() {
    try {
      return this.#choices?.status === "ready" ? this.#choices.availability() : undefined;
    } catch {
      return undefined;
    }
  }

  #state(): State {
    const session = this.#choices?.status === "ready" && this.#choices.runtime.sessionSignal;
    if (session && !openedInSession(this.model, session))
      return { options: [], current: undefined, problem: "access-lost" };
    const input = this.#availability();
    if (!input) return { options: [], current: undefined, problem: "unavailable" };
    const shown = this.model.shown;
    const hint = shown.status === "ready" ? shown.application : undefined;
    const options = optionsFor(this.#offers, input, this.model.physicalTarget, this.#selected, hint);
    const current = exact(options, this.#selected) ?? undefined;
    const problem = this.#problem(current);
    return { options, current, problem };
  }

  #problem(current: Option | undefined) {
    if (this.#selected) return current ? current.reason : "build";
    if (this.#choices?.status === "ready" && !this.#choices.enabled.size) return "none-enabled";
    return undefined;
  }

  get blocked() {
    return this.#offers.length > 0 && !!this.#state().problem;
  }

  get usable() {
    if (this.#closed || !this.#selected || !this.#offers.length || this.#reopen.pending) return false;
    const { current, problem } = this.#state();
    return !!current && !problem;
  }

  #routing() {
    const visit = this.#selected && this.#visit();
    if (!visit || visit.problem || !visit.current?.offer.routing) return;
    return { plate: visit.plate, offer: visit.current.offer, choices: visit.choices };
  }

  #visit() {
    const choices = this.#choices;
    const plate = this.#plate;
    if (this.#closed || !plate || choices?.status !== "ready" || !canEditLibrary(this.model)) return;
    return { choices, plate, ...this.#state(), pinned: !!this.#selected };
  }

  updated() {
    if (this.#selected || this.model.printSetup) return;
    const visit = this.#visit();
    if (!visit || visit.problem) return;
    const [only, extra] = suggestedRows(visit.options, "preferred");
    if (only && !extra && firstImport(this.model, visit.plate)) this.#dialog.open(undefined, visit, only);
  }

  #open(axis: Axis | "save" | "preferred" | "source" | "recheck") {
    return (event: Event) => {
      const visit = this.#visit();
      if (!visit || (axis !== "engine" && visit.problem)) return;
      if (axis !== "preferred" && axis !== "source") return this.#dialog.open(event, visit, axis);
      const matches = suggestedRows(visit.options, axis);
      if (!matches.length) return this.update();
      const destination = matches.length === 1 && matches[0] ? matches[0] : "engine";
      this.#dialog.open(event, { ...visit, options: matches }, destination);
    };
  }

  setup() {
    if (!this.#offers.length) return this.#reopen.missing(this.#selected);
    const state = this.#state();
    const { options, current, problem } = state;
    if (this.#choices?.status === "loading") return html`<p role="status">Checking browser profiles…</p>`;
    if (problem === "access-lost") return html`<p role="status">${reasonText(problem)}</p>`;
    if (problem === "unavailable")
      return html`<p role="status">Browser profiles unavailable.
      <button type="button" class="chip" @click=${this.retry}>Retry profiles</button></p>`;
    const disabled = !canEditLibrary(this.model);
    const suggested = options.find((entry) => entry.suggested);
    const reason = problemFor(state, suggested);
    const active = current ? optionName(current, "engine") : this.#selected?.distributionId;
    return html`<div class="slicer-page-browser-setup">
      ${control("Engine", active ?? "Choose browser engine", this.#open("engine"), disabled)}
      <span class="slicer-page-caption">Run on · This device</span>
      ${current ? this.#profiles(current, disabled || !!problem) : nothing}
      ${this.materials.setup()}
      ${problem ? nothing : this.#reopen.render(this.#open("recheck"))}
      ${this.#suggestions(options, suggested, reason, disabled)}
    </div>`;
  }

  #suggestions(
    options: readonly Option[],
    suggested: Option | undefined,
    reason: string | undefined,
    disabled: boolean,
  ) {
    return html`
      ${reason ? html`<p class="slicer-page-caption" data-profile-error=${reason}>${reasonText(reason)} ${settingLink()}</p>` : nothing}
      ${
        suggested && !reason
          ? html`<button type="button" class="chip" ?disabled=${disabled}
        @click=${this.#open("preferred")}>Use preferred · ${suggested.engine}</button>`
          : nothing
      }
      ${
        options.some((row) => row.source)
          ? html`<button type="button" class="chip" ?disabled=${disabled}
        @click=${this.#open("source")}>Review source engine</button>`
          : nothing
      }
    `;
  }

  #profiles(option: Option, disabled: boolean) {
    const { profiles, target } = option.offer.native;
    return html`
      ${control("Machine", profiles.machine.id, this.#open("machine"), disabled)}
      <span class="slicer-page-caption">${target.printer} · ${target.nozzleMicrons / 1000} mm</span>
      ${profiles.filaments.map((profile, index) => control(`Filament ${index + 1}`, profile.id, this.#open(index), disabled))}
    `;
  }

  bar() {
    if (!this.#offers.length || !this.#selected) return nothing;
    const { current, problem } = this.#state();
    if (!current || problem) return html`<span class="slicer-page-caption">Check browser profile in Setup</span>`;
    const readOnly = !canEditLibrary(this.model);
    return html`<button type="button" class="chip slicer-page-browser-process" aria-haspopup="dialog"
      aria-label=${`Global process profile: ${current.offer.native.profiles.process.id}`} ?disabled=${readOnly}
      @click=${this.#open("process")}>${current.offer.native.profiles.process.id}</button>
      <button type="button" class="chip" ?disabled=${readOnly} @click=${this.#open("save")}>Save as…</button>
      ${this.#saved ? html`<span role="status">Saved <bdi>${this.#saved}</bdi> in this browser.</span>` : nothing}`;
  }
}
