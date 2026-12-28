import { type BrowserRuntime, ResourceController, runtimeFor, type Session } from "@prism3d/shared/runtime";
import { html, LitElement, nothing } from "lit";
import type { SectionContext } from "../settings";
import type {
  Answer,
  BindingEdit,
  BindingFlow,
  BindingPort,
  Candidate,
  Destination,
  Link,
  Owner,
  Problem,
} from "./contracts";
import { action, choice, focusStep, roles, warning } from "./controls";
import { current, describe, details, edits, links, review } from "./links";

type Inventory = Answer<readonly Destination[]>;
type Step = "detail" | "remove" | "saving" | "saved" | { error: Problem };

export abstract class DeviceBindings extends LitElement {
  static override properties = { settings: { attribute: false }, runtime: { attribute: false } };
  declare settings: SectionContext | undefined;
  declare runtime: BrowserRuntime | undefined;
  protected abstract readonly owner: Owner;
  protected abstract accepts(destination: Destination, candidate: Candidate): boolean;
  private readonly inventory = new ResourceController<Inventory>(this);
  private session: Session | undefined;
  private port: BindingPort | undefined;
  private step: Step = "detail";
  private focusKey: string | undefined;
  private pending: AbortController | undefined;

  protected override createRenderRoot() {
    return this;
  }

  private active() {
    const context = this.settings;
    if (!this.isConnected || !context?.bindingFlow || context.session.access.role !== "admin") return;
    const runtime = this.runtime ?? runtimeFor(this.ownerDocument);
    const actual = runtime.session;
    const expected = context.session;
    const port = context.devices?.owners[this.owner];
    if (
      !port ||
      actual?.access.role !== "admin" ||
      actual.epoch !== expected.epoch ||
      actual.access.profile !== expected.access.profile ||
      actual.access.version !== expected.access.version
    )
      return;
    return { port, runtime, session: actual };
  }

  override disconnectedCallback() {
    this.reset();
    super.disconnectedCallback();
  }

  private reset() {
    this.pending?.abort();
    this.pending = undefined;
    this.session = undefined;
    this.port = undefined;
    this.inventory.use(undefined, undefined);
    this.step = "detail";
  }

  protected override willUpdate(previous: Map<string, SectionContext | undefined>) {
    const active = this.active();
    if (this.session !== active?.session || this.port !== active?.port) {
      this.reset();
      if (!active) return;
      const { port, runtime, session } = active;
      this.session = session;
      this.port = port;
      this.inventory.use(runtime, {
        owner: { id: this.owner },
        key: ["device-links"],
        oneVisit: true,
        reportRefreshing: true,
        read: async (context) => (context.session === session ? port.list(context) : { error: "denied" }),
      });
    }
    const flow = this.settings?.bindingFlow;
    const prior = previous.get("settings")?.bindingFlow;
    if (previous.has("settings") && (flow?.link !== prior?.link || flow?.candidate !== prior?.candidate)) {
      this.step = "detail";
      if (flow?.link) this.focusKey = "heading";
    }
  }

  protected override updated() {
    const inventory = this.inventory.value;
    if (inventory?.status === "ready" && "error" in inventory.data && inventory.data.error === "denied") {
      this.settings?.bindingFlow?.deny();
      return;
    }
    if (!this.focusKey || !this.settings?.visible || !this.querySelector("h2, [role=alert]")) return;
    focusStep(this, this.focusKey);
    this.focusKey = undefined;
  }

  private show = (step: Step, focus = "heading") => {
    this.step = step;
    this.focusKey = focus;
    this.requestUpdate();
  };

  private async save(flow: BindingFlow, link: Link, candidate?: Candidate) {
    const active = this.active();
    if (!active || active.session !== this.session || this.pending || !this.settings?.visible) return;
    const pending = new AbortController();
    this.pending = pending;
    this.show("saving");
    const { port, runtime } = active;
    const result = await runtime
      .mutate<readonly BindingEdit[], Answer<null>>(
        {
          owner: { id: this.owner },
          record: () => ["device-links", link.destination.id],
          write: async (input, context) => {
            pending.signal.throwIfAborted();
            const request = { ...context, signal: AbortSignal.any([context.signal, pending.signal]) };
            if (input.length === 1 && input[0]) return port.edit(input[0], request);
            if (input.length > 1 && port.detachGroup) return port.detachGroup(input, request);
            return { error: "unavailable" };
          },
          effects: (answer, _, cache) => {
            if (!("error" in answer && answer.error === "denied")) cache.invalidate(["device-links"]);
          },
        },
        edits(link, candidate),
      )
      .catch(() => ({ error: "uncertain" }) as const);
    if (pending.signal.aborted || this.session !== this.active()?.session) return;
    this.pending = undefined;
    if ("error" in result && result.error === "denied") return flow.deny();
    if (link !== this.settings.bindingFlow?.link) return;
    this.show("error" in result ? result : "saved");
  }

  protected override render() {
    const flow = this.settings?.bindingFlow;
    if (!flow || !this.session) return nothing;
    const result = this.inventory.value;
    if (result?.status === "failed" || (result?.status === "ready" && "error" in result.data)) {
      const problem = result.status === "ready" && "error" in result.data ? result.data.error : "unavailable";
      if (problem === "denied") return warning(problem);
      return html`${warning(problem)}${action("Try again", () => this.inventory.retry())}`;
    }
    if (result?.status !== "ready" || result.refreshing || !("data" in result.data)) {
      return html`<p role="status">Loading links…</p>`;
    }
    const destinations = result.data.data;
    if (flow.link) return this.assignment(flow, flow.link, destinations);
    if (flow.candidate) return this.choices(flow, flow.candidate, destinations);
    const saved = destinations.flatMap(links);
    return saved.length
      ? saved.map((link) =>
          choice(link.destination.name, link.assignments.map(describe).join("; "), () => flow.open(this.owner, link)),
        )
      : html`<p class="quiet" data-state="empty">No links for ${this.owner} yet.</p>`;
  }

  private choices(flow: BindingFlow, candidate: Candidate, destinations: readonly Destination[]) {
    const eligible = destinations.filter((item) => this.accepts(item, candidate));
    if (!eligible.length)
      return html`<p class="quiet" data-state="incompatible">No compatible ${this.owner} destinations.</p>`;
    return eligible.map((destination) => {
      const assignments = destination.assignments.filter(
        ({ endpoint }) => endpoint.capability === candidate.target.endpoint.capability,
      );
      return choice(
        destination.name,
        assignments.length ? `Replace · ${assignments.map(describe).join("; ")}` : destination.kind,
        () => flow.open(this.owner, { destination, assignments }),
      );
    });
  }

  private assignment(flow: BindingFlow, link: Link, destinations: readonly Destination[]) {
    const candidate = flow.candidate;
    if (this.step === "saving") return html`<p role="status">Saving…</p>`;
    if (this.step === "saved")
      return html`<h2 tabindex="-1">${link.destination.name}</h2>
      <p role="status" data-state="saved">${candidate ? `${roles[candidate.target.endpoint.capability]} linked · ${candidate.label} · ${candidate.reading}` : "Link removed"}</p>
      ${action("Done", flow.done, true)}`;
    if (typeof this.step === "object") return html`${warning(this.step.error)}${action("Reload links", flow.done)}`;
    if (!current(link, destinations, candidate) || (candidate && !this.accepts(link.destination, candidate))) {
      return html`${warning("changed")}${action("Reload links", flow.done)}`;
    }
    const cancel = () => (this.step === "remove" ? this.show("detail", "remove") : flow.done());
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        cancel();
      }
    };
    return html`<div class="device-assignment" @keydown=${onKey}>
      <header class="settings-page-heading-row"><h2 tabindex="-1" class="settings-page-card-title">${this.heading(link, candidate)}</h2>
        <span class="settings-page-scope">Admin</span></header>
      ${candidate ? review(link, candidate, () => void this.save(flow, link, candidate)) : this.inspect(flow, link)}
      ${action(this.step === "detail" && !candidate ? "Done" : "Cancel", cancel)}
    </div>`;
  }

  private heading(link: Link, candidate?: Candidate) {
    if (this.step === "remove") return "Remove this link?";
    if (!candidate) return link.destination.name;
    if (link.assignments.length)
      return `Replace the ${roles[candidate.target.endpoint.capability].toLowerCase()} source?`;
    return candidate.target.endpoint.capability === "switch"
      ? "Review switch link"
      : `Review ${link.destination.kind} link`;
  }

  private inspect(flow: BindingFlow, link: Link) {
    if (this.step === "remove")
      return html`${details(link)}
      <p>Only this assignment will be removed. History stays with its source. Dependent automations lose their input. The provider stays connected.</p>
      ${action("Remove link", () => void this.save(flow, link), true)}`;
    return html`${details(link)}
      ${link.assignments.map((item) =>
        action(
          link.assignments.length > 1
            ? `Change ${roles[item.endpoint.capability].toLowerCase()} source`
            : "Change source",
          () => flow.change(this.owner, { destination: link.destination, assignments: [item] }),
        ),
      )}
      ${action("Remove link", () => this.show("remove"), false, "remove")}`;
  }
}
