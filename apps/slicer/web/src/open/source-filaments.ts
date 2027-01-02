import type { RestoredManifest } from "../import/editable-manifest";
import type { Painting } from "../import/paint";
import type { Project } from "../import/plates";
import { id } from "../import/volumes";
import { isFilamentSlot } from "./part-filaments";
import type { Model } from "./read-model";
import type { Occurrence } from "./source-parts";

export function objectSlot(project: Project, object: number) {
  const slot = id(project.objects.get(object)?.settings.get("extruder")) - 1;
  return isFilamentSlot(slot) ? slot : undefined;
}

// A staged editable 3MF contributes geometry, not its editor overlay. Keep its build-item defaults too.
const savedSlots = new WeakMap<RestoredManifest, ReadonlyMap<number, number>>();

function savedSlot(manifest: RestoredManifest, index: number) {
  const slots = savedSlots.get(manifest);
  if (slots) return slots.get(index);
  const entries = new Map<number, number>();
  for (const { parts } of manifest.plates) {
    for (const { item, filament } of parts) if (filament !== undefined) entries.set(item, filament);
  }
  savedSlots.set(manifest, entries);
  return entries.get(index);
}

export function sourceFilament(model: Model, part: Occurrence) {
  if (model.format !== "3mf" || part.kind !== "3mf") return;
  const { project } = model;
  const saved = project.editable && savedSlot(project.editable, part.item.index);
  return saved ?? objectSlot(project, part.item.id);
}

type Layers = NonNullable<ReturnType<Painting["get"]>>;
// Shared meshes retain a single set of slots, not one decoded table per copy or page request.
const colors = new WeakMap<Layers, ReadonlySet<number>>();

function meshSlots(layers: Layers) {
  const previous = colors.get(layers);
  if (previous) return previous;
  const slots = new Set<number>();
  for (const layer of layers) {
    if (layer.kind !== "filament") continue;
    layer.visit({
      split() {},
      leaf(_face, state) {
        if (isFilamentSlot(state - 1)) slots.add(state - 1);
      },
    });
  }
  colors.set(layers, slots);
  return slots;
}

export function paintedFilaments(model: Model, part: Occurrence) {
  // Review counts only printable uses; the writer still retains every source face.
  if (!part.printable || model.format !== "3mf" || part.kind !== "3mf") return;
  const slots = new Set<number>();
  for (const { mesh } of part.item.parts) {
    const layers = model.project.paint.get(mesh);
    if (layers) for (const slot of meshSlots(layers)) slots.add(slot);
  }
  return slots.size ? Array.from(slots).sort((a, b) => a - b) : undefined;
}
