import type { RevisionSelection } from "@prism3d/shared/library";
import type { OriginCredit } from "../import/editable-manifest";
import { retainedMetadata } from "./editable-audit";
import type { PartSource } from "./source-parts";

type SourceRecord = { original: number; items: ReadonlyMap<number, number> };

export function credit(source: PartSource) {
  const { model } = source;
  if (model.format === "3mf") return retainedMetadata(model.project);
  if (model.format === "step" && model.authors) return [["Designer", model.authors] as const];
  return [];
}

/** Retain inert source credit on resaves, even when a plate is now empty. */
export class EditableOrigins {
  readonly entries: OriginCredit[] = [];
  readonly #keys = new Map<string, number>();
  readonly #sources = new Map<number, SourceRecord>();

  constructor(sources: Iterable<PartSource>, revisions: ReadonlyMap<number, RevisionSelection>) {
    for (const source of sources) this.#sources.set(source.id, this.#source(source, revisions.get(source.id)));
  }

  #source(source: PartSource, revision: RevisionSelection | undefined): SourceRecord {
    const fields = credit(source);
    const original = this.#add({
      name: source.name,
      ...(revision && { revision }),
      ...(fields.length && { credit: fields }),
    });
    const saved = source.model.format === "3mf" ? source.model.project.editable : undefined;
    const items = new Map<number, number>();
    if (!saved) return { original, items };
    const prior = saved.origins.map((entry) => this.#add(entry));
    for (const { parts } of saved.plates) {
      for (const part of parts) items.set(part.item, prior[part.source] ?? original);
    }
    return { original, items };
  }

  #add(entry: OriginCredit) {
    const key = JSON.stringify(entry);
    const known = this.#keys.get(key);
    if (known !== undefined) return known;
    const index = this.entries.push(entry) - 1;
    this.#keys.set(key, index);
    return index;
  }

  item(source: number, item: number) {
    const record = this.#sources.get(source);
    return record?.items.get(item) ?? record?.original;
  }
}
