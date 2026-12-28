import {
  type BrowserRuntime,
  type ReadValue,
  type Resource,
  ResourceController,
  type Session,
} from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import { change, records, simulate, workshop } from "../../api";
import type { Command, Draft, Entry, Failure, Workshop } from "../../contract";
import { type Editor, form, triggers } from "./editor";
import { details, historyList, identity, simulation } from "./evidence";
import { browse, confirm, inspect } from "./manage";
import { action, title, warning } from "./views";

export type Screen =
  | { kind: "list" }
  | { kind: "new" }
  | { kind: "inspect" | "Enable" | "Disable" | "Delete"; entry: Entry }
  | { kind: "edit"; editor: Editor }
  | { kind: "preview"; stage: "Validate" | "Preview"; draft: Draft; editor: Editor }
  | { kind: "history"; selection: { index: number; key: string } | null };

type Answer<T> = T extends Resource<infer Value> ? Value : never;
type History = Answer<typeof records>;
type Preview = Answer<ReturnType<typeof simulate>>;
const home: Screen = { kind: "list" };

function failure<T extends { ok: true } | { ok: false; code: Failure }>(value: ReadValue<T> | undefined) {
  if (value?.status === "signed-out") return "Forbidden";
  if (value?.status === "not-installed" || value?.status === "failed") return "Unavailable";
  return value?.status === "ready" && !value.data.ok ? value.data.code : null;
}

class AutomationsRules extends LitElement {
  declare runtime: BrowserRuntime;
  #list = new ResourceController<Answer<typeof workshop>>(this);
  #history = new ResourceController<History>(this);
  #preview = new ResourceController<Preview>(this);
  #session: Session | null = null;
  #screen: Screen = home;
  #pending: AbortController | null = null;
  #error: Failure | null = null;
  #focus: string | null = null;
  #deleted = false;

  protected override createRenderRoot() {
    return this;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#list.use(this.runtime, workshop);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#clear();
  }

  #clear() {
    this.#pending?.abort();
    this.#pending = null;
    this.#screen = home;
    this.#deleted = false;
    this.#history.use(undefined, undefined);
    this.#preview.use(undefined, undefined);
    this.#error = null;
  }

  protected override willUpdate() {
    if (this.#session !== this.runtime.session) {
      this.#session = this.runtime.session;
      this.#clear();
    }
    if (
      [failure(this.#list.value), failure(this.#history.value), failure(this.#preview.value), this.#error].includes(
        "Forbidden",
      )
    ) {
      this.#clear();
      this.#error = "Forbidden";
    }
  }

  #open(screen: Screen, focus = "") {
    if (this.#pending) return;
    if (screen.kind !== "history" || this.#screen.kind !== "history") {
      this.#history.use(this.runtime, screen.kind === "history" ? records : undefined);
    }
    this.#preview.use(this.runtime, screen.kind === "preview" ? simulate(screen.draft, screen.stage) : undefined);
    this.#screen = screen;
    this.#deleted = false;
    this.#error = null;
    this.#focus = focus;
    this.requestUpdate();
  }

  protected override updated() {
    if (this.#focus === null) return;
    const target = this.#focus ? this.querySelector<HTMLElement>(`[data-focus="${this.#focus}"]`) : null;
    const heading = target ?? this.querySelector<HTMLElement>("[tabindex='-1']");
    if (heading) {
      heading.focus();
      this.#focus = null;
    }
  }

  async #submit(command: Command) {
    if (this.#pending) return;
    const pending = new AbortController();
    this.#pending = pending;
    this.requestUpdate();
    const result = await this.runtime.mutate(change, { command, signal: pending.signal }).catch(() => null);
    if (this.#pending !== pending) return;
    this.#pending = null;
    if (result?.ok) {
      this.#open(home);
      this.#deleted = "Delete" in command;
      return;
    }
    this.#error = result?.code ?? "Unavailable";
    this.requestUpdate();
  }

  protected override render() {
    const list = this.#list.value;
    if (this.#error === "Forbidden") return warning("Forbidden");
    if (list?.status === "ready" && list.refreshing) return html`<p role="status">Refreshing automations…</p>`;
    const error = failure(list);
    if (error) return html`${warning(error)}${action("Try again", () => this.#list.retry())}`;
    if (list?.status !== "ready" || !list.data.ok) return html`<p role="status">Loading automations…</p>`;
    return this.#workspace(list.data.value.List);
  }

  #workspace(data: Workshop) {
    const history = this.#screen.kind === "history";
    return html`<div class="automations-page-stack" .inert=${!!this.#pending} aria-busy=${!!this.#pending}
      @keydown=${this.#escape}>
      <div class="automations-page-actions">
        <button class="chip" aria-pressed=${!history} @click=${() => this.#open(home)}>Automations</button>
        <button class="chip" aria-pressed=${history} @click=${() => this.#open({ kind: "history", selection: null })}>Run history</button>
      </div>
      ${this.#error ? warning(this.#error) : nothing}
      ${this.#deleted ? html`<p role="status" data-result="deleted">Automation deleted. Its run history was deleted too.</p>` : nothing}
      <div class="automations-page-grid">${this.#body(data)}</div>
    </div>`;
  }

  #escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || this.#pending) return;
    const screen = this.#screen;
    if (screen.kind === "edit" && screen.editor.stage !== "form") {
      const stage = screen.editor.stage;
      this.#open({ kind: "edit", editor: { ...screen.editor, stage: "form" } }, stage === "review" ? "" : stage);
    } else if (screen.kind === "preview") this.#open({ kind: "edit", editor: screen.editor });
    else if (screen.kind === "history" && screen.selection) this.#back(screen.selection.index);
    else this.#open(home);
  }

  #body(data: Workshop) {
    const screen = this.#screen;
    const { choices } = data;
    const open = (next: Screen, focus?: string) => this.#open(next, focus);
    if (screen.kind === "list") return browse(data, open, () => this.#list.retry());
    if (screen.kind === "history") return this.#runs(choices, screen.selection);
    if (screen.kind === "preview") return this.#simulation(choices, screen);
    if (screen.kind === "new")
      return triggers(
        choices,
        (trigger) =>
          this.#open({
            kind: "edit",
            editor: {
              stage: "form",
              trigger,
              expected: null,
              id: crypto.randomUUID(),
              name: title(trigger),
              condition: null,
              notify: null,
            },
          }),
        () => this.#open(home),
      );
    if (screen.kind === "edit")
      return form(
        choices,
        screen.editor,
        (editor, focus) => {
          if (editor.stage !== screen.editor.stage) return this.#open({ kind: "edit", editor }, focus);
          this.#screen = { kind: "edit", editor };
          this.requestUpdate();
        },
        (draft) =>
          this.#open({ kind: "preview", stage: "Validate", editor: { ...screen.editor, stage: "form" }, draft }),
        () => this.#open(home),
      );
    if (screen.kind === "inspect") return inspect(choices, screen.entry, open);
    return confirm(screen.kind, screen.entry, open, (command) => void this.#submit(command));
  }

  #back(index: number) {
    this.#open({ kind: "history", selection: null }, `run-${index}`);
  }

  #runs(choices: Workshop["choices"], selection: Extract<Screen, { kind: "history" }>["selection"]) {
    const records = this.#history.value;
    const error = failure(records);
    if (error) return html`${warning(error)}${action("Try again", () => this.#history.retry())}`;
    if (records?.status !== "ready" || records.refreshing || !records.data.ok)
      return html`<p role="status">Loading history…</p>`;
    const items = records.data.value.History;
    if (selection) {
      const item = items.find((entry) => identity(entry) === selection.key);
      return details(item ?? "Restricted", choices, () => this.#back(selection.index));
    }
    return historyList(items, (index, key) => {
      // Reauthorize on disclosure. A new run may have shifted every row.
      this.#history.retry();
      this.#open({ kind: "history", selection: { index, key } });
    });
  }

  #simulation(choices: Workshop["choices"], screen: Extract<Screen, { kind: "preview" }>) {
    const result = this.#preview.value;
    return simulation(choices, screen.draft.rule, {
      error: failure(result),
      answer: result?.status === "ready" && result.data.ok ? result.data.value : null,
      preview: () => this.#open({ ...screen, stage: "Preview" }),
      save: () => void this.#submit({ Save: screen.draft }),
      edit: () => this.#open({ kind: "edit", editor: screen.editor }),
    });
  }
}

customElements.define("automations-rules", AutomationsRules);
