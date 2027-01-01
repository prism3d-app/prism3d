import { html, nothing } from "lit";
import type { EngineChoices } from "../../availability/preferences";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { type Axis, matchesAxis, type Option, sameBuild } from "../../profiles/offers";
import { type PersonalProfile, personalProfiles, savePersonal } from "../../profiles/personal";
import { reviewProcess } from "../../settings/process";
import { switchProfile } from "../../settings/switch-profile";
import { PartDialog } from "./part-dialog-host";
import {
  optionRows,
  optionTitle,
  personalRows,
  profileReview,
  reasonText,
  saveError,
  unavailableEngines,
} from "./profile-options";

interface Visit {
  readonly plate: EditorPlateId;
  readonly choices: Extract<EngineChoices, { status: "ready" }>;
  readonly current: Option | undefined;
  readonly options: readonly Option[];
  readonly pinned: boolean;
  readonly signal: AbortSignal;
}

type Mode = "keep" | "profile" | "restore";

export class ProfileDialog {
  readonly #dialog: PartDialog;
  #pending: AbortController | undefined;

  constructor(
    host: HTMLElement,
    private readonly model: OpenModel,
    private readonly saved: (name: string) => void,
  ) {
    this.#dialog = new PartDialog(host, this.close);
    this.#dialog.element.setAttribute("data-profile-picker", "");
  }

  close = () => {
    this.#pending?.abort();
    this.#pending = undefined;
    this.#dialog.close();
  };

  open(event: Event, context: Omit<Visit, "signal">, axis: Axis | "save" | Option) {
    this.close();
    this.#pending = new AbortController();
    const signal = this.#pending.signal;
    const visit = { ...context, signal };
    if (event.currentTarget instanceof HTMLElement) this.#dialog.opener = event.currentTarget;
    if (typeof axis === "object") return this.#review(visit, axis);
    if (axis === "save") return this.#name(visit);
    if (axis === "process" && visit.current && context.choices.runtime.session?.remembered) {
      this.#waiting("Reading personal profiles");
      void personalProfiles(context.choices.runtime, visit.current.offer.selection, signal).then((entries) => {
        if (!signal.aborted) this.#list(visit, axis, entries);
      });
    } else this.#list(visit, axis, []);
  }

  #list(visit: Visit, axis: Axis, entries: readonly PersonalProfile[]) {
    const title = optionTitle(axis);
    const current = visit.current;
    const rows = visit.options.filter(({ offer }) => !current || matchesAxis(axis, current.offer, offer));
    const available = rows.filter((row) => !row.reason);
    const choose = (row: Option) => this.#review(visit, row);
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      ${available.length ? nothing : html`<p role="alert">No matching profile. Check the printer, nozzle and enabled engines.</p>`}
      <div class="slicer-page-profile-options">
        ${optionRows(axis, available, choose)}
        ${axis === "engine" ? unavailableEngines(rows) : nothing}
        ${current ? personalRows(entries, (entry) => this.#review(visit, current, entry)) : nothing}
      </div>
      ${this.#cancel()}`,
    );
  }

  #hasEdits(visit: Visit) {
    const values = this.model.plans.process(visit.plate);
    return Object.keys(values?.global ?? {}).length > 0;
  }

  #review(visit: Visit, option: Option, personal?: PersonalProfile) {
    const compatible = !!visit.current && sameBuild(visit.current.offer, option.offer);
    const edited = compatible && this.#hasEdits(visit);
    const title = edited || personal ? "Switch process profile?" : "Check printer profile";
    const apply = (mode: Mode) => void this.#apply(visit, option, mode, personal);
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      ${profileReview(option)}
      ${personal ? html`<strong>${personal.name}</strong>` : nothing}
      ${this.#explain(compatible, visit.pinned)}
      ${edited ? html`<p>Keep Global edits or replace them with the profile’s values?</p>` : nothing}
      <div class="slicer-page-plate-dialog-actions">
        ${
          compatible
            ? this.#switchActions(visit, apply, edited, personal)
            : html`<button type="button" data-action="primary" @click=${() => apply("restore")}>Use printer profile</button>`
        }
        ${this.#cancel()}
      </div>`,
    );
  }

  #explain(compatible: boolean, pinned: boolean) {
    if (compatible) return html`<p>Plate and part overrides stay in the project.</p>`;
    return pinned
      ? html`<p>This switches to the selected build’s settings. Your previous values are kept for switching back.</p>`
      : nothing;
  }

  #switchActions(visit: Visit, apply: (mode: Mode) => void, edited: boolean, personal?: PersonalProfile) {
    return html`
      ${
        edited
          ? html`<button type="button" class="chip" @click=${() => this.#name(visit)}>Save as…</button>
        <button type="button" data-action="secondary" @click=${() => apply("keep")}>Keep edits</button>`
          : nothing
      }
      <button type="button" data-action="primary" @click=${() => apply("profile")}>
        ${personal ? "Use personal profile" : "Use profile values"}
      </button>
    `;
  }

  #cancel() {
    return html`<button type="button" data-action="secondary" @click=${this.close} autofocus>Cancel</button>`;
  }

  #waiting(title: string) {
    this.#dialog.show(title, html`<p role="status">${title}…</p>${this.#cancel()}`);
  }

  async #apply(visit: Visit, option: Option, mode: Mode, personal?: PersonalProfile) {
    const { offer } = option;
    const { choices, plate, signal, pinned } = visit;
    this.#waiting("Checking profile");
    const request = {
      selection: offer.selection,
      mode,
      ...(!pinned && { materials: offer.materials }),
      ...(mode === "profile" && personal && { global: personal.global }),
    };
    const answer = await switchProfile(this.model, plate, choices, request, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (answer?.status === "changed") return this.close();
    const reason = answer?.reason ?? "unavailable";
    this.#failure(visit, option, reason);
  }

  #failure(visit: Visit, option: Option, reason: string) {
    this.#dialog.show(
      "Profile not changed",
      html`
      <h2 class="slicer-page-subtitle">Profile not changed</h2>
      <p role="alert" data-error=${reason}>${reasonText(reason)} Your edits are unchanged.</p>
      ${
        reason === "conflict" || reason === "shared-global"
          ? html`<button type="button" data-action="primary" @click=${() => this.#apply(visit, option, "restore")}>Restore saved settings</button>`
          : nothing
      }
      ${this.#cancel()}`,
    );
  }

  #name(visit: Visit, name = "", error?: string) {
    const scope = visit.choices.runtime.session?.remembered;
    const title = "New personal profile";
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      ${
        scope
          ? html`<form class="slicer-page-plate-form" @submit=${(event: SubmitEvent) => {
              event.preventDefault();
              if (event.currentTarget instanceof HTMLFormElement) {
                const value = event.currentTarget.querySelector("input")?.value ?? "";
                void this.#save(visit, value);
              }
            }}>
        <label class="slicer-page-plate-input">Profile name
          <input class="text-field" .value=${name} name="name" maxlength="100" required autofocus>
        </label>
        <p>Global process only · This browser</p>
        <p>Plate and part overrides, filaments and purge stay in the project. Shared defaults won’t change.</p>
        ${error ? html`<p role="alert" data-error=${error}>${saveError(error)}</p>` : nothing}
        <div class="slicer-page-plate-dialog-actions"><button type="submit" data-action="primary">Save profile</button>${this.#cancel()}</div>
      </form>`
          : html`<p role="status">Use a remembered personal browser to save a profile.</p>${this.#cancel()}`
      }`,
    );
  }

  async #save(visit: Visit, name: string) {
    const { choices, plate, signal } = visit;
    this.#waiting("Checking Global settings");
    const review = await reviewProcess(this.model, plate, choices, signal).catch(() => undefined);
    if (signal.aborted) return;
    if (review?.status !== "ready" || !review.current()) return this.#name(visit, name, "unavailable");
    const result = await savePersonal(choices.runtime, this.model, plate, name, signal);
    if (signal.aborted) return;
    if (result.status === "refused") return this.#name(visit, name, result.reason);
    this.close();
    this.saved(name.trim());
  }
}
