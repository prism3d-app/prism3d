import { foreignSettings } from "../import/foreign";
import { retainedMetadata } from "./editable-audit";
import { isNote } from "./notice-kind";
import type { Model } from "./read-model";
import { restoredDocument } from "./restore-editable";
import { paintedFilaments, sourceFilament } from "./source-filaments";
import type { Occurrence, PartSource } from "./source-parts";
import type { Item, Notice, Opened } from "./worker-side";

// One screenful plus room to scroll. Never clone thousands of names just to show a count.
export const PAGE = 100;
const LABEL_LENGTH = 256;
export const label = (text: string | null) => text?.slice(0, LABEL_LENGTH) ?? null;

export function itemSummary(part: Occurrence, source: PartSource | undefined): Item {
  const { ref, origin, name, printable } = part;
  const filament = source && sourceFilament(source.model, part);
  const paint = source && paintedFilaments(source.model, part);
  return {
    index: ref.index,
    name: label(name),
    printable,
    ...(origin && { ref }),
    ...(source?.marked.has(ref.index) && { warning: true }),
    ...(filament !== undefined && { filament }),
    ...(paint && { paintedFilaments: paint }),
  };
}

export function notice(row: Notice): Notice {
  if ((row.kind === "step" || row.kind === "step-shape" || row.kind === "step-gaps") && row.name !== null) {
    return { ...row, name: row.name.slice(0, LABEL_LENGTH) };
  }
  if (row.kind === "settings") return { ...row, key: label(row.key) };
  if (row.kind === "feature") return { ...row, feature: row.feature.slice(0, LABEL_LENGTH) };
  if (row.kind === "paint") return { ...row, attribute: row.attribute.slice(0, LABEL_LENGTH) };
  return row;
}

function creditOf(model: Model) {
  if (model.format === "step") return label(model.authors ?? null) ?? undefined;
  if (model.format !== "3mf") return;
  const metadata = new Map(retainedMetadata(model.project));
  const creator = metadata.get("Creator") ?? metadata.get("Author") ?? metadata.get("Designer");
  const license = metadata.get("LicenseTerms") ?? metadata.get("License");
  const line = [creator, license]
    .filter(Boolean)
    .map((value) => label(value ?? null))
    .join(" · ");
  return line || undefined;
}

function projectSettings(model: Model) {
  if (model.format !== "3mf") return {};
  const { project } = model;
  if (project.editable) return { document: restoredDocument(project.editable) };
  const foreign = foreignSettings(project);
  const application = label(project.application);
  return { ...(application && { application }), ...(foreign && { foreign }) };
}

export function summary(model: Model): Opened {
  const { format, warnings } = model;
  const plates =
    format === "3mf"
      ? model.project.plates.map((p) => ({
          number: p.number,
          name: label(p.name),
          items: p.items.length,
          outside: p.outside.length,
          ...(p.origin === null && { acceptsParts: false as const }),
        }))
      : [{ number: 1, name: null, items: format === "stl" ? 1 : model.bodies.length, outside: 0 }];
  // STEP emits warnings before notes. Other readers only report warnings.
  const notes = warnings.filter(isNote).length;
  const credit = creditOf(model);
  return {
    status: "ready",
    format,
    plates,
    warnings: warnings.length - notes,
    notes,
    ...(credit && { credit }),
    ...projectSettings(model),
  };
}
