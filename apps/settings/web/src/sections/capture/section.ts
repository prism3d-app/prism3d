import { ResourceController } from "@prism3d/shared/runtime";
import { html, nothing } from "lit";
import { LocalSettingsSection, type SectionSession, SettingsReadError } from "../sign-in/session";
import { type Capture, captureResource, type Edit, type Outcome, send } from "./api";
import { receipt } from "./assignment";
import { deviceKey } from "./channels";
import type { Editor, Problem, Screen, View } from "./controls";
import { captureLinks, returnToDevice } from "./device";
import { matchesScope } from "./impact";
import { matchesOverride } from "./override-review";
import { currentPreview, type Preview } from "./preview";
import { denied, readFailure, screen } from "./view";
import "./capture.css";

let nextSection = 0;
type Page = Screen | { kind: "denied" };

export class SettingsCapture extends LocalSettingsSection {
  private readonly fieldPrefix = `capture-${++nextSection}`;
  private readonly reader = new ResourceController<Capture>(this);
  private binding: SectionSession | undefined;
  private pending: AbortController | undefined;
  private page: Page = { kind: "home" };
  private problem: Problem | undefined;
  private focusKey: string | undefined;
  private readError: Error | undefined;

  private lease() {
    return this.settings?.capture ? this.sectionSession(true, "including-ingress") : undefined;
  }

  private bind() {
    const lease = this.lease();
    if (lease?.session === this.binding?.session) return;
    this.reset();
    if (!lease || !this.settings?.visible) return;
    this.binding = lease;
    this.reader.use(lease.runtime, captureResource(lease.session));
  }

  protected override willUpdate() {
    this.bind();
    const value = this.reader.value;
    this.recordFailure(value?.status === "failed" ? value.error : undefined);
    const editing = "editor" in this.page ? this.page.editor : this.page;
    if (value?.status === "ready" && "draft" in editing && value.data.edit.revision !== editing.draft.base.revision) {
      this.pending?.abort();
      this.page = { kind: "conflict" };
      this.focusKey = "alert";
    }
  }

  private recordFailure(error: Error | undefined) {
    if (error && error !== this.readError) this.focusKey = "alert";
    this.readError = error;
    if (error instanceof SettingsReadError && error.status === 403) this.deny();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.reset();
  }

  private reset() {
    this.pending?.abort();
    this.pending = undefined;
    this.reader.use(undefined, undefined);
    this.binding = undefined;
    this.page = { kind: "home" };
    this.problem = undefined;
    this.focusKey = undefined;
    this.readError = undefined;
  }

  private deny() {
    this.pending?.abort();
    this.reader.use(undefined, undefined);
    this.show({ kind: "denied" }, "alert");
  }

  private show = (page: Page, focus?: string) => {
    this.page = page;
    this.problem = undefined;
    this.focusKey = focus;
    this.requestUpdate();
  };

  private fail = (problem: Problem) => {
    this.problem = problem;
    this.focusKey = "alert";
    this.requestUpdate();
  };

  private back = () => {
    const page = this.page;
    if (page.kind === "device") this.show({ kind: "home" }, deviceKey(page.draft.device));
    if (page.kind === "override") {
      const { draft, focus } = returnToDevice(page.draft);
      this.show({ kind: "device", draft }, focus);
    }
    if (page.kind === "create") this.show({ kind: "home" }, "create");
    if (page.kind === "edit") this.show({ kind: "home" }, page.draft.trigger);
    if (page.kind === "review") this.show(page.editor, "review");
    if (page.kind === "phase") this.show({ kind: "edit", draft: page.draft }, page.phase);
    if (page.kind === "cell")
      this.show({ kind: "phase", draft: page.draft, phase: page.choice.phase }, page.choice.purpose);
    if (page.kind === "assign") this.show({ kind: "home" }, page.draft.trigger);
    if (page.kind === "applied") this.show({ kind: "home" }, page.receipt.trigger);
  };

  private reload = () => {
    this.show({ kind: "home" }, "heading");
    this.reader.retry();
  };

  private review = (editor: Editor, edit: Edit) => {
    void this.submit("preview", editor, edit);
  };

  private apply = () => {
    const page = this.page;
    if (page.kind === "review") void this.submit("save", page.editor, page.edit);
  };

  private canSubmit(edit: Edit) {
    const value = this.reader.value;
    return (
      !this.pending &&
      this.settings?.visible &&
      value?.status === "ready" &&
      !value.refreshing &&
      value.data.edit.revision === edit.revision
    );
  }

  private current(binding: SectionSession) {
    return binding === this.binding && binding.session === this.lease()?.session;
  }

  private async submit(operation: "preview" | "save", editor: Editor, edit: Edit) {
    const binding = this.binding;
    if (!binding || !this.current(binding) || !this.canSubmit(edit)) return;
    const pending = new AbortController();
    this.pending = pending;
    this.show({ kind: operation === "preview" ? "previewing" : "saving", editor });
    const result = await send(binding.runtime, operation, edit, pending.signal);
    if (this.pending === pending) this.pending = undefined;
    if (pending.signal.aborted || !this.current(binding)) return;
    this.complete(result, editor, edit);
  }

  private reviewable(editor: Editor, preview: Preview) {
    const value = this.reader.value;
    if (value?.status !== "ready" || !currentPreview(value.data, preview)) return false;
    return editor.kind === "override"
      ? matchesOverride(value.data, editor.draft, preview)
      : matchesScope(editor, preview);
  }

  private complete(result: Outcome, editor: Editor, edit: Edit) {
    if (result.kind === "denied") return this.deny();
    if (result.kind === "review") {
      if (!this.reviewable(editor, result.preview)) return this.show({ kind: "conflict" }, "alert");
      return this.show({ kind: "review", editor, edit, preview: result.preview }, "heading");
    }
    if (result.kind === "saved") {
      this.show(
        editor.kind === "assign" ? { kind: "applied", receipt: receipt(editor.draft) } : { kind: "saved" },
        "heading",
      );
      this.reader.retry();
    } else if (result.kind === "invalid" || result.kind === "failed") {
      this.show(editor);
      this.fail(result.kind);
    } else {
      this.show({ kind: result.kind }, "alert");
    }
  }

  protected override updated() {
    const key = this.focusKey;
    if (key === undefined) return;
    if (!this.settings?.visible) {
      this.focusKey = undefined;
      return;
    }
    const trigger = [...this.querySelectorAll<HTMLElement>("[data-key]")].find((node) => node.dataset["key"] === key);
    const target =
      this.querySelector<HTMLElement>('[aria-invalid="true"]') ??
      trigger ??
      this.querySelector<HTMLElement>(key === "alert" ? '[role="alert"]' : "h2");
    if (!target) return;
    this.focusKey = undefined;
    target.focus();
  }

  protected override render() {
    if (!this.binding) return nothing;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) this.back();
    };
    return html`<div id="capture" tabindex="-1" @keydown=${key}>
      ${this.content()}
    </div>`;
  }

  private content() {
    const value = this.reader.value;
    if (this.page.kind === "denied") {
      return denied(Boolean(this.settings?.ingressPath), () => this.settings?.navigate("/settings"));
    }
    if (value?.status === "failed")
      return readFailure(this.reload, this.page.kind === "saved" || this.page.kind === "applied");
    if (value?.status !== "ready" || value.refreshing) {
      return html`<p role="status" data-state="loading">Loading capture settings…</p>`;
    }
    const view: View = {
      data: value.data,
      prefix: this.fieldPrefix,
      links: captureLinks(this.settings),
      problem: this.problem,
      show: this.show,
      fail: this.fail,
      back: this.back,
      review: this.review,
      apply: this.apply,
      reload: this.reload,
    };
    return html`${this.page.kind === "saved" ? html`<p role="status" data-state="saved">Changes saved.</p>` : nothing}
      <div class="settings-page-columns">${screen(view, this.page)}</div>`;
  }
}

customElements.define("settings-capture", SettingsCapture);
