import { html, nothing } from "lit";
import type { OpenModel } from "../../open/open-model";
import { materials, notices } from "../../profiles/generic";
import { savedBase } from "../../profiles/snapshot";

export function projectFilament(model: OpenModel, disabled: boolean) {
  const selected = model.printSetup?.materialId ?? "";
  const edited = model.plates.some(({ id }) => model.plans.hasDraft(id));
  return html`<label class="slicer-page-hardware-row">
    <span class="slicer-page-caption">Filament</span>
    <select class="text-field" aria-label="Project filament" ?disabled=${disabled || edited}
      @change=${({ currentTarget }: Event) => {
        if (currentTarget instanceof HTMLSelectElement && !model.selectMaterial(currentTarget.value))
          currentTarget.value = selected;
      }}>
      <option value="" .selected=${!selected}>Choose a material</option>
      ${selected && !materials.includes(selected) ? html`<option selected disabled>${selected} · Not in catalog</option>` : nothing}
      ${materials.map((id) => html`<option value=${id} .selected=${selected === id}>Generic ${id.toUpperCase()}</option>`)}
    </select>
  </label>
  ${edited ? html`<p class="slicer-page-caption">Reset print edits before changing material.</p>` : nothing}
  <details class="slicer-page-caption">
    <summary>Print profile sources</summary>
    ${notices.map(([name, text]) => html`<details><summary>${name}</summary><p class="slicer-page-hardware-license">${text}</p></details>`)}
  </details>`;
}

export function missingProfile(model: OpenModel) {
  const base = savedBase(model.printSetup);
  const lost = model.printSetup?.snapshot || model.plates.some(({ id }) => model.plans.hasDraft(id));
  if (base)
    return html`Use the original printer and ${base.match.nozzleMicrons / 1000} mm nozzle.
    If the nozzle’s flow is unknown, choose a diameter with the correct flow type in Setup.`;
  if (lost)
    return html`The saved profile can’t be verified. Your edits are kept. Open a copy with the original profile to review them.`;
  return html`Choose a printer, nozzle size and generic filament in Setup. If there’s no match, try another combination.
    You can still arrange parts and save.`;
}
