import { html, nothing } from "lit";
import { LocalSettingsSection, type SectionSession, signIn } from "../sign-in/session";
import { type Command, decidePairing, type Problem, type Review } from "./api";
import { decision, entry, result } from "./view";
import "./section.css";

type State =
  | { kind: "entry"; problem?: Problem }
  | { kind: "looking" | "sending" }
  | { kind: "review"; review: Review }
  | { kind: "approved" | "denied" };

export class SettingsApproveBrowser extends LocalSettingsSection {
  static override properties = { ...LocalSettingsSection.properties, code: { attribute: false } };
  declare code: string | undefined;
  private lease: SectionSession | undefined;
  private action: AbortController | undefined;
  private expiry: ReturnType<typeof setTimeout> | undefined;
  private ticker: ReturnType<typeof setInterval> | undefined;
  private state: State = { kind: "entry" };

  override connectedCallback() {
    super.connectedCallback();
    this.ownerDocument.defaultView?.addEventListener("pagehide", this.leave);
  }

  override disconnectedCallback() {
    this.ownerDocument.defaultView?.removeEventListener("pagehide", this.leave);
    this.stop();
    this.state = { kind: "entry" };
    this.lease = undefined;
    super.disconnectedCallback();
  }

  protected override willUpdate(changed: Map<PropertyKey, unknown>) {
    const lease = this.settings?.visible ? this.sectionSession() : undefined;
    if (this.lease?.session === lease?.session && !changed.has("code")) return;
    const previous = this.lease;
    this.stop();
    this.lease = lease;
    this.state = { kind: "entry" };
    if (lease?.session.remembered && (!previous || previous.session === lease.session)) this.reviewScan(lease);
  }

  private reviewScan(lease: SectionSession) {
    const { code } = this;
    if (!code) return;
    void this.updateComplete.then(() => {
      if (this.isCurrent(lease) && lease === this.lease && this.code === code) void this.lookup(code);
    });
  }

  private leave = () => {
    this.stop();
    this.show({ kind: "entry" });
  };

  private stop() {
    this.action?.abort();
    this.action = undefined;
    clearTimeout(this.expiry);
    clearInterval(this.ticker);
  }

  private show(state: State) {
    this.state = state;
    this.requestUpdate();
    void this.updateComplete.then(() => {
      if (this.state === state) this.querySelector<HTMLElement>("[data-review-focus]")?.focus();
    });
  }

  private async lookup(code: string) {
    if (this.state.kind !== "entry" || !code.trim()) return;
    this.show({ kind: "looking" });
    await this.run({ kind: "lookup", code });
  }

  private submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (event.currentTarget instanceof HTMLFormElement) {
      void this.lookup(String(new FormData(event.currentTarget).get("code") ?? ""));
    }
  };

  private decide = (kind: "approve" | "deny") => {
    if (this.state.kind !== "review") return;
    const { review } = this.state;
    if (Date.now() >= review.deadline) return this.end("ended");
    this.show({ kind: "sending" });
    void this.run({ kind, review });
  };

  private async run(command: Command) {
    const { lease } = this;
    if (!lease?.session.remembered || !this.isCurrent(lease)) return;
    this.action?.abort();
    const action = new AbortController();
    this.action = action;
    const reply = await lease.runtime
      .mutate(decidePairing, { ...command, signal: action.signal })
      .catch(() => ({ kind: "problem", problem: "unavailable" }) as const);
    if (action.signal.aborted || !this.isCurrent(lease)) return;
    this.stop();
    if (reply.kind === "review") this.wait(reply.review);
    else if (reply.kind === "problem") this.end(reply.problem);
    else this.show(reply);
  }

  private wait(review: Review) {
    const remaining = Math.min(300_000, review.deadline - Date.now());
    if (remaining <= 0) return this.end("ended");
    this.expiry = setTimeout(() => this.end("ended"), remaining);
    this.ticker = setInterval(() => this.requestUpdate(), 1000);
    this.show({ kind: "review", review });
  }

  private end(problem: Problem) {
    this.stop();
    if (problem === "signed-out" && this.settings) signIn(this.ownerDocument, this.settings);
    else this.show({ kind: "entry", problem });
  }

  private back = () => {
    this.stop();
    this.settings?.navigate("/settings?view=your-sign-in");
  };

  protected override render() {
    if (!this.lease) return nothing;
    return html`<section id="approve-browser" tabindex="-1" aria-labelledby="settings-approve-browser-heading"
      class="settings-page-card settings-page-approve-browser">
      ${
        this.lease.session.remembered
          ? this.content()
          : html`<h2 id="settings-approve-browser-heading">Approve a browser</h2>
        <p role="alert" data-code="personal_required">Sign in on a personal browser to approve another browser.</p>`
      }
    </section>`;
  }

  private content() {
    const state = this.state;
    switch (state.kind) {
      case "entry":
        return entry(state.problem, this.submit, this.back);
      case "review":
        return decision(state.review, this.decide, this.back);
      case "approved":
      case "denied":
        return result(state.kind, this.back);
      case "looking":
      case "sending":
        return html`<h2 id="settings-approve-browser-heading" tabindex="-1" data-review-focus>
        ${state.kind === "looking" ? "Checking the code" : "Finishing the decision"}</h2>
        <button type="button" data-action="secondary" @click=${this.back}>Cancel</button>`;
    }
  }
}

customElements.define("settings-approve-browser", SettingsApproveBrowser);
