import type { ProfileOffer } from "../../profiles/offers";
import type { reviewDraft } from "../../settings/draft-process";
import type { Binding, Field, IntentValue, ReviewedBindings } from "../../settings/intent";
import type { reviewProcess } from "../../settings/process";

export type Review =
  Extract<Awaited<ReturnType<typeof reviewProcess>>, { status: "ready" }> | NonNullable<ReturnType<typeof reviewDraft>>;

interface Presentation {
  readonly label: string;
  readonly group: string;
  readonly aliases?: readonly string[];
  readonly help?: string;
}

/** Reviewed app data for an exact build. The file, preset and package cannot supply UI. */
export interface ProcessCatalog extends ReviewedBindings {
  readonly profile?: Omit<ProfileOffer, "selection" | "fields">;
  readonly fields: readonly (Binding & { readonly display?: Presentation })[];
}

const standard = [
  ["Quality", "layer-height", "regular", "Layer height", "Layer thickness"],
  ["Quality", "layer-height", "first", "First layer height", "Initial layer height"],
  ["Quality", "seam", "position", "Seam", "Seam position"],
  ["Strength", "wall-loops", "shell", "Wall loops", "Perimeters"],
  ["Strength", "solid-layers", "top", "Top layers", "Top shell layers", "Top solid layers"],
  ["Strength", "solid-layers", "bottom", "Bottom layers", "Bottom shell layers", "Bottom solid layers"],
  ["Infill", "density", "sparse", "Density", "Sparse infill density", "Fill density"],
  ["Infill", "pattern", "sparse", "Pattern", "Sparse infill pattern", "Fill pattern"],
  ["Infill", "overlap", "wall", "Wall overlap", "Infill perimeter overlap"],
  ["Speed", "speed", "outer-wall", "Outer wall", "External perimeter speed", "Outer wall speed"],
  ["Speed", "speed", "inner-wall", "Inner wall", "Perimeter speed", "Inner wall speed"],
  ["Speed", "speed", "travel", "Travel", "Travel speed"],
  ["Support & brim", "supports", "mode", "Support mode", "Generate supports", "Enable support"],
  ["Support & brim", "supports", "style", "Style", "Support style"],
  ["Support & brim", "brim", "type", "Brim", "Brim type"],
] as const;

export interface ProcessField extends Presentation {
  readonly field: Field;
  readonly shortcut: boolean;
  readonly order: number;
}

function presentation(binding: Binding, display?: Presentation) {
  const index = standard.findIndex(([, meaning, role]) => binding.meaning === meaning && binding.role === role);
  const match = standard[index];
  if (match) {
    const [group, , , label, ...aliases] = match;
    const help =
      binding.meaning === "wall-loops"
        ? "More loops add material around the outline where there’s room."
        : display?.help;
    return {
      group,
      label,
      aliases: [...aliases, ...(display?.aliases ?? [])],
      ...(help && { help }),
      order: index,
      shortcut: true,
    };
  }
  if (binding.meaning === "line-width" && binding.role === "outer-wall") {
    return {
      group: "Line widths",
      label: "Outer wall width",
      order: standard.length,
      shortcut: false,
      aliases: ["External perimeter width", "External perimeter extrusion width", "Outer wall line width"],
      help: "Sets the width of the outside line, not every line in the print.",
    };
  }
  if (display) return { ...display, order: standard.length + 1, shortcut: false };
  return undefined;
}

export function processFields(review: Review, catalog?: ProcessCatalog) {
  const result: ProcessField[] = [];
  for (const field of review.fields) {
    if (field.rule.scope !== "process" || !field.binding) continue;
    const entry = catalog?.fields.find(({ key, scope }) => key === field.rule.key && scope === "process");
    const description = presentation(field.binding, entry?.display);
    if (description) result.push({ ...description, field });
  }
  return result.sort((a, b) => a.order - b.order);
}

export function searchFields(fields: readonly ProcessField[], query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return fields.filter(({ group, label, aliases }) => {
    const text = [group, label, ...(aliases ?? [])].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function resolveField(target: Review["plate"], { field }: ProcessField) {
  return target.resolve({ site: { scope: "process" }, field: { native: field.rule.key } });
}

export function relativeLabel(basis: Extract<IntentValue, { mode: "relative" }>["basis"]) {
  if (basis === "bambu-studio:wall-inset") return "wall inset";
  return basis === "layer-height" ? "layer height" : "nozzle diameter";
}

export function formatValue(value: IntentValue | undefined) {
  if (!value) return "Not set";
  if (value.mode === "automatic") return "Automatic";
  if (value.mode === "relative") return `${value.value}% of ${relativeLabel(value.basis)}`;
  if (typeof value.value === "boolean") return value.value ? "On" : "Off";
  return `${value.value}${unitSuffix(value.unit)}`;
}

export function unitSuffix(unit: string | null) {
  if (!unit || unit === "count") return "";
  return unit === "%" || unit === "percent" ? "%" : ` ${unit}`;
}
