import { type BrowserRuntime, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { LitElement, nothing } from "lit";
import type { SectionContext } from "../../../../../../shared/web/src/settings";
import { browserSettings } from "../../availability/picker";
import { type EngineChoices, watchBrowserEngines } from "../../availability/preferences";
import { type BrowserEngineRow, browserEngineCard } from "./browser-engines";
import "./settings.css";

type Ready = Extract<EngineChoices, { status: "ready" }>;

interface Visit {
  readonly runtime: BrowserRuntime;
  readonly session: Session;
  watch?: ReturnType<typeof watchBrowserEngines>;
  choices: EngineChoices;
  saving: boolean;
  feedback: string;
  focus?: string;
}

const feedback = {
  saved: "Browser engine preference saved.",
  stale: "Your preferences changed. Check the latest choices and try again.",
  unavailable: "Couldn’t confirm the change. Check the latest choices before trying again.",
  invalid: "This browser engine preference could not be saved.",
} as const;

class SlicerSettings extends LitElement {
  static override properties = {
    settings: { attribute: false },
    runtime: { attribute: false },
  };

  declare settings: SectionContext | undefined;
  declare runtime: BrowserRuntime | undefined;
  #visit: Visit | undefined;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.requestUpdate();
  }

  override disconnectedCallback() {
    this.#stop();
    super.disconnectedCallback();
  }

  protected override willUpdate() {
    const settings = this.settings;
    const runtime = settings?.visible ? (this.runtime ?? runtimeFor(this.ownerDocument)) : undefined;
    const session = runtime?.session;
    if (!runtime || !session || settings?.session !== session) return this.#stop();
    if (this.#visit?.runtime === runtime && this.#visit?.session === session) return;
    this.#stop();
    const visit: Visit = { runtime, session, choices: { status: "loading" }, saving: false, feedback: "" };
    this.#visit = visit;
    visit.watch = watchBrowserEngines(runtime, (value) => this.#received(visit, value));
  }

  #received(visit: Visit, value: EngineChoices) {
    if (this.#visit !== visit) return;
    const active = this.ownerDocument.activeElement;
    if (value.status !== "ready" && active instanceof HTMLElement && this.contains(active)) {
      const focus = active.dataset["engineSwitch"];
      if (focus) visit.focus = focus;
    }
    visit.choices = value;
    this.requestUpdate();
  }

  protected override updated() {
    const visit = this.#visit;
    if (!visit?.focus || visit.choices.status === "loading" || !this.#current(visit)) return;
    const active = this.ownerDocument.activeElement;
    const id = visit.focus;
    delete visit.focus;
    if (active && active !== this.ownerDocument.body) return;
    const button = Array.from(this.querySelectorAll<HTMLButtonElement>("[data-engine-switch]")).find(
      (entry) => entry.dataset["engineSwitch"] === id && !entry.disabled,
    );
    (button ?? this.querySelector<HTMLElement>("#browser-engines"))?.focus({ preventScroll: true });
  }

  #stop() {
    const visit = this.#visit;
    this.#visit = undefined;
    visit?.watch?.unsubscribe();
  }

  #current(visit: Visit) {
    return (
      this.#visit === visit &&
      this.settings?.visible &&
      this.settings.session === visit.session &&
      visit.runtime.session === visit.session
    );
  }

  #rows(choices: Ready): readonly BrowserEngineRow[] | undefined {
    const input = choices.availability();
    return input ? browserSettings(input) : undefined;
  }

  #changeable(visit: Visit, id: string, enabled: boolean) {
    const { choices } = visit;
    if (!this.#current(visit) || visit.saving || choices.status !== "ready") return;
    const row = this.#rows(choices)?.find(({ distributionId }) => distributionId === id);
    return row && row.enabled !== enabled && (!enabled || !row.restriction) ? choices : undefined;
  }

  async #change(visit: Visit, id: string, enabled: boolean) {
    const choices = this.#changeable(visit, id, enabled);
    if (!choices) return this.requestUpdate();
    visit.saving = true;
    visit.feedback = "";
    this.requestUpdate();
    const outcome = await choices.setEnabled(id, enabled).catch(() => "unavailable" as const);
    if (!this.#current(visit)) return;
    visit.saving = false;
    visit.feedback = feedback[outcome];
    this.requestUpdate();
  }

  #ready(visit: Visit, rows: readonly BrowserEngineRow[]) {
    return browserEngineCard(
      {
        status: "ready",
        rows,
        saving: visit.saving,
        change: (id, enabled) => void this.#change(visit, id, enabled),
      },
      visit.feedback,
    );
  }

  protected override render() {
    const visit = this.#visit;
    if (!visit || !this.#current(visit)) return nothing;
    const { choices } = visit;
    const rows = choices.status === "ready" ? this.#rows(choices) : undefined;
    if (rows) return this.#ready(visit, rows);
    if (choices.status === "loading") return browserEngineCard({ status: "loading" }, visit.feedback);
    return browserEngineCard({ status: "unavailable", retry: () => visit.watch?.retry() }, visit.feedback);
  }
}

export { SlicerSettings as element };
