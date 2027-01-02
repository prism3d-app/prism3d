import { html } from "lit";
import { encode } from "../../settings/intent";
import type { previewDestination } from "../../settings/switch-profile";
import { formatValue, processFields, resolveField } from "./process-fields";

type Preview = Extract<Awaited<ReturnType<typeof previewDestination>>, { status: "ready" }>;

/** Defaults aren't overrides. Compare the resolved values instead of seeding the destination with them. */
export function differences({ draft, checked }: Preview) {
  const unsupported = [];
  const changed = [];
  let equal = 0;
  for (const item of processFields(draft)) {
    const { binding } = item.field;
    const original = resolveField(draft.plate, item);
    if (!binding || original.status !== "ready" || !original.effective) continue;
    const source = original.effective.value;
    const native = checked.resolve({
      site: { scope: "process" },
      field: { meaning: binding.meaning, role: binding.role },
    });
    const before = `${item.label}: ${formatValue(source)}`;
    if (native.status !== "ready" || !native.effective) {
      unsupported.push(html`<p>${before} · Not applied</p>`);
      continue;
    }
    const after = native.effective.value;
    const value = encode(native.field, source);
    if (value !== undefined && value === encode(native.field, after)) equal++;
    else changed.push(html`<p>${before} becomes ${formatValue(after)}.</p>`);
  }
  return html`<div class="slicer-page-profile-options" data-profile-differences>
    <strong>Not supported · ${unsupported.length}</strong>${unsupported}
    <strong>Different · ${changed.length}</strong>${changed}
    <p>${equal} settings match. Your saved profile and edits stay in the project.</p>
  </div>`;
}
