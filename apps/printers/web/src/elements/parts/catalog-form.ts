import type { CatalogPart } from "@prism3d/shared/hardware-catalog";
import { html, nothing } from "lit";
import { catalogKind, catalogPartName, choices, sizeKey, sizeName } from "./catalog-facts";
import { fieldValue } from "./form-data";
import type { IndividualPart } from "./individual-api";
import { addition, type PartDraft } from "./part-intake-fields";

export function catalogDraft(entry: CatalogPart, data: FormData, existing?: IndividualPart): PartDraft {
  const selected = fieldValue(data, "size");
  const size = entry.sizes.find((choice) => sizeKey(choice) === selected);
  if (entry.sizes.length && !size) return { error: "Choose a catalog size." };
  const reference = { catalog_entry: entry.id, catalog_size: size ? selected : null };
  if (existing) return { kind: "link", id: existing.id, revision: existing.revision, reference };
  return addition(data, { ...reference, name: catalogPartName(entry, size), kind: catalogKind(entry) });
}

export function catalogSizeInput(entry: CatalogPart) {
  if (!entry.sizes.length) return nothing;
  const [first, second] = entry.sizes;
  if (first && !second) {
    return html`<p>Size: <strong>${sizeName(first)}</strong></p><input type="hidden" name="size" value=${sizeKey(first)} />`;
  }
  return html`<label data-field>Size
    <select name="size" required>
      <option value="" selected disabled>Choose a size</option>
      ${choices(entry).map(({ id, name }) => html`<option value=${id}>${name}</option>`)}
    </select>
  </label>`;
}
