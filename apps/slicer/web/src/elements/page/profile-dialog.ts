import { html, nothing } from "lit";
import type { EditorPlateId } from "../../open/editor-document";
import type { OpenModel } from "../../open/open-model";
import { type Axis, matchesAxis, type Option, sameBuild } from "../../profiles/offers";
import { type PersonalProfile, personalProfiles, savePersonal } from "../../profiles/personal";
import { reviewProcess } from "../../settings/process";
import { PartDialog } from "./part-dialog-host";
import { optionRows, optionTitle, personalRows, profileReview, saveError, unavailableEngines } from "./profile-options";
import { RecipeDialog, type Visit } from "./recipe-dialog";

type Mode = "keep" | "profile" | "restore";

export class ProfileDialog {
  readonly #dialog: PartDialog;
  readonly #recipe: RecipeDialog;
  #pending: AbortController | undefined;

  constructor(
    host: HTMLElement,
    private readonly model: OpenModel,
    private readonly saved: (name: string) => void,
    verified: (plate: EditorPlateId) => void,
  ) {
    this.#dialog = new PartDialog(host, this.close);
    this.#recipe = new RecipeDialog(model, this.#dialog, this.close, verified);
    this.#dialog.element.setAttribute("data-profile-picker", "");
  }

  close = () => {
    this.#pending?.abort();
    this.#pending = undefined;
    this.#dialog.close();
  };

  open(event: Event | undefined, context: Omit<Visit, "signal">, axis: Axis | "save" | "recheck" | Option) {
    this.close();
    this.#pending = new AbortController();
    const signal = this.#pending.signal;
    const visit = { ...context, signal };
    if (event?.currentTarget instanceof HTMLElement) this.#dialog.opener = event.currentTarget;
    if (axis === "recheck") return this.#recheck(visit);
    if (typeof axis === "object") return this.#review(visit, axis);
    if (axis === "save") return this.#name(visit);
    if (axis === "process" && visit.current && context.choices.runtime.session?.remembered) {
      this.#waiting("Reading personal profiles");
      void personalProfiles(context.choices.runtime, visit.current.offer.selection, signal).then((entries) => {
        if (!signal.aborted) this.#list(visit, axis, entries);
      });
    } else this.#list(visit, axis, []);
  }

  #recheck(visit: Visit) {
    const option = visit.current;
    if (!option || option.reason) return this.close();
    void this.#recipe.apply(visit, option, { selection: option.offer.selection, mode: "restore", revalidate: true });
  }

  #list(visit: Visit, axis: Axis, entries: readonly PersonalProfile[]) {
    const title = optionTitle(axis);
    const current = visit.current;
    const rows = visit.options.filter(({ offer }) => !current || matchesAxis(axis, current.offer, offer));
    const available = rows.filter((row) => !row.reason);
    const choose = (row: Option) => {
      if (axis === "engine" && current === row) return this.#recheck(visit);
      this.#review(visit, row);
    };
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
      ${
        axis === "engine" && current && !current.reason
          ? html`<button type="button" class="chip"
        @click=${() => this.#recipe.effective(visit, current)}>Review effective settings</button>`
          : nothing
      }
      ${this.#cancel()}`,
    );
  }

  #hasEdits(visit: Visit) {
    const values = this.model.plans.process(visit.plate);
    return Object.keys(values?.global ?? {}).length > 0;
  }

  #review(visit: Visit, option: Option, personal?: PersonalProfile) {
    const compatible = !!visit.current && sameBuild(visit.current.offer, option.offer);
    if (!compatible) return this.#recipe.review(visit, option);
    const edited = this.#hasEdits(visit);
    const title = edited || personal ? "Switch process profile?" : "Check printer profile";
    const apply = (mode: Mode) => void this.#apply(visit, option, mode, personal);
    this.#dialog.show(
      title,
      html`
      <h2 class="slicer-page-subtitle">${title}</h2>
      ${profileReview(option)}
      ${personal ? html`<strong>${personal.name}</strong>` : nothing}
      <p>Plate and part overrides stay in the project.</p>
      ${edited ? html`<p>Keep Global edits or replace them with the profile’s values?</p>` : nothing}
      <div class="slicer-page-plate-dialog-actions">
        ${this.#switchActions(visit, apply, edited, personal)}
        ${this.#cancel()}
      </div>`,
    );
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

  #apply(visit: Visit, option: Option, mode: Mode, personal?: PersonalProfile) {
    return this.#recipe.apply(visit, option, {
      selection: option.offer.selection,
      mode,
      ...(mode === "profile" && personal && { global: personal.global }),
    });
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
