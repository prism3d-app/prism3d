import { html, nothing } from "lit";
import type { EngineChoices } from "../../availability/preferences";
import type { EditorPlateId } from "../../open/editor-document";
import type { ProfileRequest } from "../../open/editor-profile";
import type { OpenModel } from "../../open/open-model";
import type { Option } from "../../profiles/offers";
import { reviewProcess } from "../../settings/process";
import { previewDestination, switchProfile } from "../../settings/switch-profile";
import { compareProfile, type ProfileComparison } from "../../settings/translation";
import type { PartDialog } from "./part-dialog-host";
import { differences } from "./profile-differences";
import { reasonText, settingLink } from "./profile-options";
import { checkTitle, effectiveValues, recipeView, reviewTitle } from "./recipe-view";

export interface Visit {
  readonly plate: EditorPlateId;
  readonly choices: Extract<EngineChoices, { status: "ready" }>;
  readonly current: Option | undefined;
  readonly options: readonly Option[];
  readonly pinned: boolean;
  readonly signal: AbortSignal;
}

function sourceChoices(visit: Visit, option: Option) {
  return visit.options.filter(
    (entry) => entry.source && entry.offer.selection.distributionId !== option.offer.selection.distributionId,
  );
}

function restoreRequest(visit: Visit, option: Option, review: ProfileComparison): ProfileRequest {
  const { selection, materials } = option.offer;
  const seed = review.kind === "translate" && review.comparisons.some((row) => row.outcome === "mapped");
  return {
    selection,
    mode: "restore",
    ...(!visit.pinned && { materials }),
    ...(seed && { translated: review.translated }),
  };
}

function needsPreview(model: OpenModel, visit: Visit, blocked: boolean) {
  return !blocked && !visit.pinned && (model.printSetup || model.plans.hasDraft(visit.plate));
}

function cannotApply(comparison: ProfileComparison) {
  return comparison.kind === "translate" && (comparison.blocked || !!comparison.file?.truncated);
}

/** One comparison and one staged commit. Closing or changing the plate cancels either operation. */
export class RecipeDialog {
  constructor(
    private readonly model: OpenModel,
    private readonly dialog: PartDialog,
    private readonly close: () => void,
    private readonly verified: (plate: EditorPlateId) => void,
  ) {}

  review(visit: Visit, option: Option) {
    const comparison = compareProfile(this.model, visit.plate, visit.current?.offer, option.offer);
    if (!comparison) return this.close();
    const title = reviewTitle(comparison, this.model, visit.pinned);
    const blocked = cannotApply(comparison);
    const request = restoreRequest(visit, option, comparison);
    if (needsPreview(this.model, visit, blocked)) {
      void this.#compare(visit, option, request, comparison);
      return;
    }
    const label = comparison.file && !visit.pinned ? `Keep ${option.engine}` : "Use printer profile";
    this.dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      ${recipeView(this.model, visit.plate, option, comparison)}
      <div class="slicer-page-plate-dialog-actions">
        ${this.#cancel(blocked ? "Keep editing" : "Cancel")}
        ${this.#alternates(visit, option, !!blocked)}
        ${
          blocked
            ? nothing
            : html`<button type="button" data-action="primary"
          @click=${() => this.apply(visit, option, request)}>${label}</button>`
        }
      </div>`,
    );
  }

  async #compare(visit: Visit, option: Option, request: ProfileRequest, comparison: ProfileComparison) {
    const { plate, choices, signal } = visit;
    const title = `Before using ${option.engine} ${option.offer.native.distribution.release}`;
    this.dialog.show(title, html`<p role="status">Checking settings…</p>${this.#cancel()}`);
    const preview = await previewDestination(this.model, plate, choices, request, option.offer, signal).catch(
      () => undefined,
    );
    if (signal.aborted) return;
    if (preview?.status !== "ready") {
      const reason = preview?.reason ?? "unavailable";
      this.dialog.show(
        title,
        html`<p role="alert" data-error=${reason}>${reasonText(reason)} Your edits are unchanged.</p>${this.#cancel("Keep editing")}`,
      );
      return;
    }
    const apply = () => (preview.current() ? this.apply(visit, option, request) : this.close());
    this.dialog.show(
      title,
      html`<h2 class="slicer-page-subtitle">${title}</h2>
      ${differences(preview)}${recipeView(this.model, plate, option, comparison)}
      <div class="slicer-page-plate-dialog-actions">
        <button type="button" data-action="primary" @click=${apply}>Use this engine</button>
        ${this.#cancel()}
      </div>`,
    );
  }

  #alternates(visit: Visit, option: Option, blocked: boolean) {
    const choices = blocked
      ? visit.options.filter((row) => !row.reason && row !== option)
      : sourceChoices(visit, option);
    return choices.map(
      (row) => html`<button type="button" class="chip"
      @click=${() => this.review(visit, row)}>Review ${row.engine}${choices.length > 1 ? ` · ${row.offer.native.profiles.process.id}` : ""}</button>`,
    );
  }

  #cancel(label = "Cancel") {
    return html`<button type="button" data-action="secondary" autofocus @click=${this.close}>${label}</button>`;
  }

  async effective(visit: Visit, option: Option) {
    const { plate, choices, signal } = visit;
    const title = "Review effective settings";
    this.dialog.show(title, html`<p role="status">Checking settings…</p>${this.#cancel()}`);
    const reviewed = await reviewProcess(this.model, plate, choices, signal, option.offer).catch(() => undefined);
    if (signal.aborted) return;
    if (reviewed?.status !== "ready" || !reviewed.current()) {
      const reason = reviewed?.status === "refused" ? reviewed.reason : "unavailable";
      this.dialog.show(title, html`<p role="alert">${reasonText(reason)}</p>${this.#cancel()}`);
      return;
    }
    this.dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      ${effectiveValues(this.model, plate, option, reviewed)}
      ${this.#cancel("Close")}`,
    );
  }

  async apply(visit: Visit, option: Option, request: ProfileRequest) {
    const { plate, choices, signal } = visit;
    const title = request.revalidate ? checkTitle(option) : "Checking profile";
    this.dialog.show(title, html`<p role="status">${title}…</p>${this.#cancel()}`);
    const answer = await switchProfile(this.model, plate, choices, request, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (answer?.status === "validated") this.verified(plate);
    if (answer && answer.status !== "refused") return this.close();
    const reason = answer?.reason ?? "unavailable";
    this.#failure(visit, option, request, reason);
  }

  #failure(visit: Visit, option: Option, request: ProfileRequest, reason: string) {
    const region = ["volume", "localSettings", "modifier"].includes(reason);
    const title = region ? "Keep the original region" : "Profile not changed";
    const retry = () => this.apply(visit, option, request);
    const restore = () => this.apply(visit, option, { selection: option.offer.selection, mode: "restore" });
    this.dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      <p role="alert" data-error=${reason}>${reasonText(reason)} Your edits are unchanged.</p>
      ${settingLink()}
      <div class="slicer-page-plate-dialog-actions">
        ${
          reason === "conflict" || reason === "shared-global"
            ? html`<button type="button" data-action="primary" @click=${restore}>Restore saved settings</button>`
            : html`<button type="button" data-action="primary" @click=${retry}>Retry</button>`
        }
        ${this.#cancel()}
      </div>`,
    );
  }
}
