import { html } from "lit";
import { encode, type Field, type IntentValue } from "../../settings/intent";
import type { previewDestination } from "../../settings/switch-profile";
import { formatValue, processFields, resolveField } from "./process-fields";

type Preview = Extract<Awaited<ReturnType<typeof previewDestination>>, { status: "ready" }>;

function sameValue(field: Field, source: IntentValue, destination: IntentValue) {
  const value = encode(field, source);
  return value !== undefined && value === encode(field, destination);
}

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
    if (sameValue(native.field, source, after)) equal++;
    else changed.push(html`<p>${before} becomes ${formatValue(after)}.</p>`);
  }
  return html`<div class="slicer-page-profile-options" data-profile-differences>
    <strong>Not supported · ${unsupported.length}</strong>${unsupported}
    <strong>Different · ${changed.length}</strong>${changed}
    <p>${equal} settings match. Your saved profile and edits stay in the project.</p>
  </div>`;
}
