import { runtimeFor } from "@prism3d/shared/runtime";
import { html, type LitElement } from "lit";
import { changeWear, type IndividualDetail, type WearResult, type WearWrite } from "./individual-api";
import { partNotice } from "./individual-view";
import { heading } from "./presentation";
import { correctionScreen } from "./wear-correction";
import type { WearActions } from "./wear-view";

const errors: Record<Exclude<WearResult, "saved">, string> = {
  changed: "The part changed. Review its current wear and try again.",
  invalid: "Check the wear totals and try again.",
  no_access: "This session is not allowed to change wear for this part.",
  unconfirmed: "Could not confirm the change. Check the current wear and history before trying again.",
};

export class WearEditor {
  private draft: IndividualDetail | undefined;
  private intent: WearWrite | undefined;
  private feedback: { text: string; error: boolean } | undefined;

  constructor(
    private readonly host: LitElement,
    private readonly focus: (selector: string) => void,
    private readonly start: () => void,
  ) {}

  get saving() {
    return this.intent !== undefined;
  }

  reset() {
    this.draft = undefined;
    this.intent = undefined;
    this.feedback = undefined;
  }

  notice() {
    return partNotice(this.feedback);
  }

  actions(detail: IndividualDetail, disabled: boolean): WearActions {
    const { id, revision } = detail.part;
    return {
      disabled,
      correct: () => {
        this.start();
        this.draft = detail;
        this.feedback = undefined;
        this.focus("h1");
        this.host.requestUpdate();
      },
      mark: () => {
        this.start();
        void this.write({ id, revision, kind: "mark_worn" });
      },
    };
  }

  private cancel = () => {
    this.reset();
    this.focus("[data-correct-wear]");
    this.host.requestUpdate();
  };

  render() {
    const draft = this.draft;
    if (!draft) return undefined;
    const { id, revision } = draft.part;
    return html`${heading("Correct wear", { label: "Back to the part", go: this.cancel, disabled: this.saving })}
      ${this.notice()}${correctionScreen(draft, this.saving, {
        cancel: this.cancel,
        save: (totals) => {
          void this.write({ id, revision, kind: "correct", expected: draft.wear, totals });
        },
        invalid: () => {
          this.feedback = { text: errors.invalid, error: true };
          this.host.requestUpdate();
        },
      })}`;
  }

  private async write(write: WearWrite) {
    if (this.saving) return;
    const runtime = runtimeFor(this.host.ownerDocument);
    const session = runtime.session;
    this.intent = write;
    this.feedback = undefined;
    this.host.requestUpdate();
    const result = await runtime.mutate(changeWear, write).catch(() => "unconfirmed" as const);
    if (!this.host.isConnected || runtime.session !== session || this.intent !== write) return;
    this.intent = undefined;
    if (result !== "invalid") {
      this.draft = undefined;
      this.focus("#part-wear-title");
    }
    this.feedback =
      result === "saved"
        ? { text: write.kind === "mark_worn" ? "Part marked as worn." : "Wear totals corrected.", error: false }
        : { text: errors[result], error: true };
    this.host.requestUpdate();
  }
}
