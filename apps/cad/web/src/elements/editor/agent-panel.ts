import { type BrowserRuntime, type ReadValue, ResourceController } from "@prism3d/shared/runtime";
import { html, type LitElement, nothing } from "lit";
import { appHref } from "../../../../../../shared/web/src/app-path";
import { depthOptions, depthTarget } from "../../agent/depth-edit";
import { type Connection, connections, ListingError, type ModelChoice, models } from "../../agent/host";
import type { OpenDesign } from "../../open/open-design";
import { exchangeView, headings, refusalMessage } from "./agent-outcome";
import "./agent.css";

const ready = <T>(value: ReadValue<T> | undefined): T | undefined =>
  value?.status === "ready" && !value.refreshing ? value.data : undefined;

const readError = (error: Error) => refusalMessage(error instanceof ListingError ? error.code : "unreachable");
const fieldValue = (event: Event) =>
  event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement ? event.target.value : "";

function modelNotice(listing: ReadValue<readonly ModelChoice["model"][]> | undefined, count: number) {
  if (listing?.status === "loading") return html`<p role="status">Reading models…</p>`;
  if (listing?.status === "failed") return html`<p role="alert">${readError(listing.error)}</p>`;
  return listing?.status === "ready" && !listing.refreshing && !count ? html`<p>No models were listed.</p>` : nothing;
}

function maySend({ shown, agent, operationRevision }: OpenDesign) {
  return (
    !agent.busy &&
    !shown.isBuilding &&
    !shown.isPaused &&
    !shown.stopped &&
    !shown.failures.size &&
    !!operationRevision()
  );
}

interface Composer {
  readonly design: OpenDesign;
  readonly runtime: BrowserRuntime;
  readonly allowSend: boolean;
}

export class AgentPanel {
  readonly #connections: ResourceController<readonly Connection[]>;
  readonly #models: ResourceController<readonly ModelChoice["model"][]>;
  #runtime: BrowserRuntime | undefined;
  #access: AbortSignal | null | undefined;
  #design: OpenDesign | undefined;
  #open = false;
  #selected: Connection | undefined;
  #model = "";
  #step = "";
  #message = "";

  constructor(private readonly host: LitElement) {
    this.#connections = new ResourceController(host);
    this.#models = new ResourceController(host);
  }

  bind(runtime: BrowserRuntime | undefined, design: OpenDesign | undefined) {
    if (this.#runtime === runtime && this.#design === design && this.#access === runtime?.sessionSignal) return;
    this.#runtime = runtime;
    this.#access = runtime?.sessionSignal;
    this.#design = design;
    this.#open = !!design && design.agent.state.status !== "idle";
    this.#step = this.#message = "";
    this.#choose(undefined);
    this.#connections.use(runtime, design && connections);
  }

  get offered() {
    const value = this.#connections.value;
    return Boolean(value?.status === "ready" && value.data.length) || value?.status === "failed";
  }

  toggle = () => {
    this.#open = !this.#open;
    this.host.requestUpdate();
  };

  tool(design: OpenDesign, modeling: boolean) {
    if (modeling || (!this.offered && design.agent.state.status === "idle")) return nothing;
    return html`<button type="button" class="chip cad-editor-agent-toggle"
      aria-expanded=${this.#open} @click=${this.toggle}>${this.#open ? "Hide agent" : "Show agent"}</button>`;
  }

  view(design: OpenDesign, modeling: boolean, allowSend: boolean) {
    const runtime = this.#runtime;
    const { state, busy } = design.agent;
    if (!runtime || !this.#open || modeling || (!this.offered && state.status === "idle")) return nothing;
    return html`<aside class="cad-editor-agent" aria-label="Agent">
      <header class="cad-editor-agent-heading"><h2 class="cad-editor-agent-title" tabindex="-1">Agent</h2>
        <span class="cad-editor-agent-tag">${headings[state.status]}</span></header>
      <div class="cad-editor-agent-exchange" ?data-working=${busy}>
        ${
          state.status === "idle"
            ? html`<p><strong>What would you like to change?</strong></p>`
            : exchangeView(state, design.shown)
        }
      </div>
      ${this.#stopControl(design.agent)}
      ${busy ? nothing : this.#composer({ design, runtime, allowSend })}
    </aside>`;
  }

  #stopControl(agent: OpenDesign["agent"]) {
    if (agent.state.status !== "working") return nothing;
    return html`<button type="button" class="cad-editor-agent-stop" data-action="secondary" @click=${() => {
      agent.stop();
      this.#focus("textarea.cad-editor-agent-field");
    }}>Stop</button>`;
  }

  #choose(connection: Connection | undefined) {
    this.#selected = connection;
    this.#model = "";
    this.#models.use(this.#runtime, connection && models(connection));
    this.host.requestUpdate();
  }

  #refresh = () => {
    this.#choose(undefined);
    this.#connections.retry();
  };

  #focus(selector: string) {
    void this.host.updateComplete.then(
      () => this.host.querySelector<HTMLElement>(selector)?.focus(),
      () => undefined,
    );
  }

  #composer({ design, runtime, allowSend }: Composer) {
    const connections = ready(this.#connections.value) ?? [];
    const connection = connections.find(
      ({ id, revision }) => id === this.#selected?.id && revision === this.#selected.revision,
    );
    const offered = (connection && ready(this.#models.value)) ?? [];
    const model = offered.find(({ id, unsuitable }) => id === this.#model && !unsuitable);
    const { number: seen, design: source } = design.shown.state;
    const target = depthTarget(source, this.#step);
    const choice = connection && model && { connection, model };
    const send = this.#sender({ design, runtime, allowSend }, seen, choice, target?.step.id);
    return html`<form class="cad-editor-agent-form" @submit=${(event: SubmitEvent) => {
      event.preventDefault();
      send?.();
    }}>
      ${this.#picker(connections, connection, offered)}
      ${this.#target(depthOptions(source), target?.step.id)}
      <p><strong>What is sent</strong></p>
      <p>Your message, the selected Extrude’s name and ID, its sketch ID, current depth, and the design units go to
        ${connection?.label ?? "the selected provider"}. No other design data, images, files or earlier messages are sent.
        The provider has its own data policy.</p>
      ${target ? html`<p>Selected step: ${target.step.name} · Current depth: ${target.depth} mm</p>` : nothing}
      <label class="cad-editor-agent-label">Message agent
        <textarea class="cad-editor-agent-field" rows="2" placeholder="Ask for a depth change…" .value=${this.#message}
          @input=${(event: Event) => {
            this.#message = fieldValue(event);
            this.host.requestUpdate();
          }}></textarea>
      </label>
      <button type="submit" class="cad-editor-agent-send" data-action="primary" ?disabled=${!send}>Send</button>
    </form>`;
  }

  #sender({ design, runtime, allowSend }: Composer, seen: number, choice?: ModelChoice, step?: string) {
    if (!allowSend || !choice || !step || !this.#message.trim() || !maySend(design)) return undefined;
    return () => {
      const request = design.agent.send(runtime, { choice, step, message: this.#message, seen });
      this.#focus(".cad-editor-agent-stop");
      void request.then(
        () => {
          if (this.host.ownerDocument.activeElement === this.host.ownerDocument.body)
            this.#focus(".cad-editor-agent-title");
        },
        () => undefined,
      );
    };
  }

  #target(supported: ReturnType<typeof depthOptions>, selected: string | undefined) {
    if (!supported.length)
      return html`<p>Choose a design with a one-sided New body Extrude that no other step uses.</p>`;
    return html`<label class="cad-editor-agent-label">Extrude step
      <select class="cad-editor-agent-field" @change=${(event: Event) => {
        this.#step = fieldValue(event);
        this.host.requestUpdate();
      }}>
        <option value="" ?selected=${!selected}>Choose a step</option>
        ${supported.map(
          ({ step, index }) =>
            html`<option value=${step.id} ?selected=${step.id === selected}>${index + 1} · ${step.name}</option>`,
        )}
      </select>
    </label>`;
  }

  #picker(
    connections: readonly Connection[],
    selected: Connection | undefined,
    offered: readonly ModelChoice["model"][],
  ) {
    const failure = this.#connections.value;
    const listing = selected ? this.#models.value : undefined;
    const settings = appHref("/settings#ai-providers", this.host.ownerDocument);
    return html`
      <label class="cad-editor-agent-label">Connection
        <select class="cad-editor-agent-field"
          @change=${(event: Event) => this.#choose(connections.find(({ id }) => id === fieldValue(event)))}>
          <option value="" ?selected=${!selected}>Choose a connection</option>
          ${connections.map(({ id, label }) => html`<option value=${id} ?selected=${id === selected?.id}>${label}</option>`)}
        </select>
      </label>
      ${failure?.status === "failed" ? html`<p role="alert">${readError(failure.error)}</p>` : nothing}
      <div class="cad-editor-agent-actions">
        <button type="button" class="chip" @click=${this.#refresh}>Refresh connections</button>
        <a class="link-chip" href=${settings}>AI providers</a>
      </div>
      <label class="cad-editor-agent-label">Model
        <select class="cad-editor-agent-field" ?disabled=${!offered.length} @change=${(event: Event) => {
          this.#model = fieldValue(event);
          this.host.requestUpdate();
        }}>
          <option value="" ?selected=${!this.#model}>Choose a model</option>
          ${offered.map(
            ({ id, name, unsuitable }) =>
              html`<option value=${id} ?disabled=${Boolean(unsuitable)} ?selected=${id === this.#model}
              >${name}${unsuitable ? ` · ${unsuitable}` : ""}</option>`,
          )}
        </select>
      </label>
      ${modelNotice(listing, offered.length)}`;
  }
}
