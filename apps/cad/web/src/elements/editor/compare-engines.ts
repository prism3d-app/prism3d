import { fitsScene } from "@prism3d/shared/viewport";
import { html, nothing, type ReactiveController, type ReactiveControllerHost } from "lit";
import type { OpenDesign } from "../../open/open-design";
import { compared, engineChoices } from "./compare-view";
import type { BuildOption, Comparison, EngineChoices, EngineComparison } from "./engine-comparison";
import "./compare-engines.css";

interface Host extends HTMLElement, ReactiveControllerHost {
  readonly design: OpenDesign | undefined;
  readonly engineComparison?: EngineComparison | undefined;
}

type Refused = Extract<Comparison, { ok: false }>;
type Refusal = Pick<Refused, "reason"> & { readonly reference?: string };
type Success = Extract<Comparison, { ok: true }>;
type Result = Awaited<ReturnType<EngineComparison["compare"]>>;

type Phase =
  | { readonly status: "choices" | "running" | "adopting" }
  | { readonly status: "refused"; readonly refusal: Refusal }
  | { readonly status: "result"; readonly report: Success; readonly preview: Result["preview"] };

interface Visit {
  readonly design: OpenDesign;
  readonly port: EngineComparison;
  readonly choices: EngineChoices;
  readonly lifetime: AbortController;
  attempt?: AbortController;
  selected?: BuildOption;
  phase: Phase;
  next: boolean;
}

const reasons: Partial<Record<Refused["reason"], string>> = {
  "missing-reference": "A picked edge or face is missing.",
  "ambiguous-reference": "A picked edge or face is ambiguous.",
  "split-reference": "A picked edge or face has split.",
  limit: "The comparison ran out of memory.",
  timeout: "The comparison took too long.",
  withdrawn: "The new engine was withdrawn.",
  cancelled: "Comparison cancelled.",
  stale: "Your design changed. Compare again before you switch.",
};

export class CompareEngines implements ReactiveController {
  #visit: Visit | undefined;
  #focus = false;

  constructor(private readonly host: Host) {
    host.addController(this);
  }

  hostDisconnected() {
    this.close(false);
  }

  hostUpdated() {
    if (this.#visit && !this.#live(this.#visit)) this.close(false);
    if (!this.#focus) return;
    this.#focus = false;
    this.host.querySelector<HTMLElement>(".cad-editor-engines-heading")?.focus();
  }

  #live(visit: Visit) {
    return (
      this.#visit === visit &&
      this.host.design === visit.design &&
      this.host.engineComparison === visit.port &&
      !visit.choices.lifetime.aborted
    );
  }

  get preview() {
    const visit = this.#visit;
    if (!visit || !this.#live(visit) || !visit.next || visit.phase.status !== "result") return undefined;
    return visit.phase.report.current().ok ? visit.phase.preview : undefined;
  }

  menuItem(closeMenu: () => void) {
    if (!this.host.engineComparison) return nothing;
    return html`<button type="button" role="menuitem" class="cad-editor-more-item"
      @click=${() => {
        closeMenu();
        this.#open();
      }}>Engines…</button>`;
  }

  #open() {
    const { design, engineComparison: port } = this.host;
    if (!design || !port) return;
    const choices = port.choices(design);
    if (!choices || choices.lifetime.aborted) {
      this.#restore();
      return;
    }
    const visit: Visit = {
      design,
      port,
      choices,
      lifetime: new AbortController(),
      phase: { status: "choices" },
      next: true,
    };
    this.#visit = visit;
    choices.lifetime.addEventListener("abort", () => this.close(false), { signal: visit.lifetime.signal, once: true });
    this.#changed(true);
  }

  #restore() {
    this.host.querySelector<HTMLElement>(".cad-editor-more-tool")?.focus();
  }

  close(restore = true) {
    const visit = this.#visit;
    if (!visit) return;
    this.#visit = undefined;
    visit.attempt?.abort();
    visit.lifetime.abort();
    this.#changed(false);
    if (restore) this.#restore();
  }

  #changed(focus: boolean) {
    this.#focus = focus;
    this.host.requestUpdate();
  }

  #keep(visit: Visit) {
    visit.attempt?.abort();
    visit.phase = { status: "choices" };
    this.#changed(true);
  }

  async #compare(visit: Visit, build: BuildOption) {
    if (!this.#live(visit) || build.unavailable || build.id === visit.choices.current.id) return;
    const revision = visit.design.operationRevision();
    if (!revision) return this.#refuse(visit, { reason: "stale" });
    visit.attempt?.abort();
    const attempt = new AbortController();
    visit.attempt = attempt;
    visit.selected = build;
    visit.phase = { status: "running" };
    this.#changed(true);
    revision.signal.addEventListener(
      "abort",
      () => {
        if (visit.phase.status !== "adopting") this.#refuse(visit, { reason: "stale" });
        attempt.abort();
      },
      { signal: attempt.signal, once: true },
    );
    const result = await visit.port
      .compare(visit.design, visit.choices, build, attempt.signal)
      .catch((): Result => ({ report: { ok: false, reason: "failed" } }));
    if (!this.#live(visit) || attempt.signal.aborted) return;
    if (!result.report.ok) return this.#refuse(visit, result.report);
    visit.next = true;
    const preview = result.preview && fitsScene(result.preview) ? result.preview : undefined;
    visit.phase = { status: "result", report: result.report, preview };
    this.#changed(true);
  }

  #refuse(visit: Visit, refusal: Refusal) {
    if (!this.#live(visit)) return;
    visit.phase = { status: "refused", refusal };
    this.#changed(true);
  }

  async #adopt(visit: Visit, report: Success) {
    const current = report.current();
    if (!this.#live(visit) || !current.ok || !current.compatible) return;
    visit.phase = { status: "adopting" };
    this.#changed(true);
    const applied = await report.adopt().catch(() => undefined);
    if (!this.#live(visit)) return;
    if (applied?.ok) this.close();
    else this.#refuse(visit, { reason: "failed" });
  }

  escape(event: KeyboardEvent) {
    if (!this.#visit || event.key !== "Escape") return false;
    this.close();
    return true;
  }

  #body(visit: Visit) {
    const phase = visit.phase;
    switch (phase.status) {
      case "choices":
        return engineChoices(
          visit.choices,
          (choice) => void this.#compare(visit, choice),
          () => this.close(),
        );
      case "running":
        return html`<p role="status">Rebuilding a copy…</p>
          <button type="button" data-action="secondary" @click=${() => this.#keep(visit)}>Cancel</button>`;
      case "adopting":
        return html`<p role="status">Using the new engine…</p>`;
      case "refused":
        return this.#recovery(visit, phase.refusal);
      case "result": {
        const report = phase.report.current();
        return report.ok
          ? compared(
              report,
              visit.next,
              Boolean(phase.preview),
              (next) => {
                visit.next = next;
                this.#changed(false);
              },
              () => void this.#adopt(visit, phase.report),
              () => this.#keep(visit),
            )
          : this.#recovery(visit, report);
      }
      default: {
        const unreachable: never = phase;
        return unreachable;
      }
    }
  }

  #recovery(visit: Visit, { reason, reference }: Refusal) {
    const choice = visit.selected;
    return html`<p role="alert">${reasons[reason] ?? "The copy could not be built."}</p>
      ${reference ? html`<p>Required reference: ${reference}</p>` : nothing}
      ${
        reason === "withdrawn"
          ? html`<button type="button" data-action="primary" @click=${() => this.#keep(visit)}>Choose another</button>`
          : choice
            ? html`<button type="button" data-action="primary"
        @click=${() => void this.#compare(visit, choice)}>${reason === "stale" ? "Compare again" : "Try again"}</button>`
            : nothing
      }
      <button type="button" data-action="secondary" @click=${() => this.#keep(visit)}>Keep current</button>`;
  }

  render() {
    const visit = this.#visit;
    if (!visit || !this.#live(visit)) return nothing;
    const heading = visit.phase.status === "choices" ? "Engines" : "Compare engines";
    return html`<aside class="cad-editor-engines" aria-labelledby="cad-editor-engines-heading">
      <h2 class="cad-editor-engines-heading" id="cad-editor-engines-heading" tabindex="-1">${heading}</h2>
      ${this.#body(visit)}
    </aside>`;
  }
}
