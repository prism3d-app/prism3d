import { ArchiveError, type Limits } from "../archive";
import { type ModelDocument, readDocument } from "./document";
import { type Budget, GEOMETRY_LIMITS, type Mesh, spend } from "./geometry";
import { type Package, readPackage } from "./package";
import { checkPlacement, compose, type Instance, type Placement } from "./placement";

/** Keep each build item separate, including repeated instances of a shared mesh. */
export interface PlacedPart extends Placement {
  readonly document: string;
  readonly id: number;
  readonly name: string | null;
  readonly type: string;
  readonly mesh: Mesh;
}

export interface BuildItem extends Instance {
  readonly index: number;
  readonly name: string | null;
  readonly parts: readonly PlacedPart[];
}

type ReadThreeMf =
  | (Package & {
      readonly status: "ready";
      readonly items: readonly BuildItem[];
      readonly documents: ReadonlyMap<string, ModelDocument>;
    })
  | { readonly status: ArchiveError["reason"]; readonly at: string };

// The XML depth limit alone doesn't bound the component graph: references can form cycles or double at each level.
const MAX_DEPTH = 32;

class Build {
  readonly #active = new Set<Instance>();

  constructor(
    readonly source: Package,
    readonly documents: ReadonlyMap<string, ModelDocument>,
    readonly budget: Budget,
  ) {}

  #resolve(from: string, entry: Instance) {
    const doc = this.documents.get(entry.document);
    const definition = doc?.objects.get(entry.id);
    const at = this.source.paths.get(from);
    if (!definition || !doc) throw new ArchiveError("damaged", at);
    if (from !== entry.document && !this.source.references.get(from)?.has(entry.document)) {
      throw new ArchiveError("unsafe", at);
    }
    return { doc, definition };
  }

  #place(from: string, entry: Instance, placement: Placement, parts: PlacedPart[]) {
    const { doc, definition } = this.#resolve(from, entry);
    if (this.#active.has(entry)) throw new ArchiveError("damaged", doc.path);
    if (this.#active.size >= MAX_DEPTH) throw new ArchiveError("too-large", doc.path);
    spend(this.budget, "instances", doc.path);
    const { shape, id, name, type } = definition;
    if ("points" in shape) {
      spend(this.budget, "points", doc.path, shape.points.length / 3);
      spend(this.budget, "triangles", doc.path, shape.triangles.length / 3);
      checkPlacement(shape, placement, doc.path);
      parts.push({ ...placement, document: entry.document, id, name, type, mesh: shape });
    } else {
      this.#active.add(entry);
      for (const child of shape) this.#place(entry.document, child, compose(placement, child, doc.path), parts);
      this.#active.delete(entry);
    }
    return name;
  }

  items() {
    const model = this.documents.get(this.source.model);
    if (!model) throw new ArchiveError("damaged", this.source.model);
    return model.items.map((item, index): BuildItem => {
      const parts: PlacedPart[] = [];
      const name = this.#place(this.source.model, item, item, parts);
      return { ...item, name, index, parts };
    });
  }
}

export async function readThreeMf(file: Blob, limits?: Limits, geometry = GEOMETRY_LIMITS): Promise<ReadThreeMf> {
  const budget = { ...geometry };
  const documents = new Map<string, ModelDocument>();
  try {
    const source = await readPackage(
      file,
      async (archive, name, path) => {
        documents.set(name, await readDocument(archive, name, path, budget));
      },
      limits,
    );
    const items = new Build(source, documents, { ...geometry }).items();
    if (!items.length && ![...source.paths.keys()].some((path) => path.endsWith(".gcode"))) {
      throw new ArchiveError("damaged", source.model);
    }
    return { status: "ready", ...source, items, documents };
  } catch (error) {
    if (!(error instanceof ArchiveError)) throw error;
    return { status: error.reason, at: error.path };
  }
}
