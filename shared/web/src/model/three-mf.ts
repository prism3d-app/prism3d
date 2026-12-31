import { ArchiveError, type Limits } from "../archive";
import { FACE_LIMITS } from "./attributes";
import { type ModelDocument, readDocument } from "./document";
import { BUILD_LIMITS, GEOMETRY_LIMITS, type Mesh } from "./geometry";
import { LimitError, type ModelLimit } from "./limit";
import { type Package, readPackage } from "./package";
import { compose, type Instance, type Placement, placedBounds } from "./placement";

/** Keep each build item separate, including repeated instances of a shared mesh. */
export interface PlacedPart extends Placement {
  /** Zero-based occurrence in BuildItem.components, shared by all leaves of that direct component. */
  readonly component: number;
  readonly document: string;
  readonly id: number;
  readonly name: string | null;
  readonly type: string;
  readonly mesh: Mesh;
  readonly bounds: ReturnType<typeof placedBounds>;
}

export interface BuildItem extends Instance {
  readonly index: number;
  readonly name: string | null;
  /** Direct components in source order. A mesh built directly is its own single component. */
  readonly components: readonly Instance[];
  readonly parts: readonly PlacedPart[];
}

export type ReadThreeMf =
  | (Package & {
      readonly status: "ready";
      readonly items: readonly BuildItem[];
      readonly documents: ReadonlyMap<string, ModelDocument>;
    })
  | { readonly status: "too-large"; readonly at: string; readonly limit: ModelLimit }
  | { readonly status: "unsafe" | "damaged" | "unreadable"; readonly at: string };

// The XML depth limit alone doesn't bound the component graph: references can form cycles or double at each level.
const MAX_DEPTH = 32;

class Build {
  readonly #active = new Set<Instance>();

  constructor(
    readonly source: Package,
    readonly documents: ReadonlyMap<string, ModelDocument>,
    readonly budget: typeof BUILD_LIMITS,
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

  #place(from: string, entry: Instance, placement: Placement, parts: PlacedPart[], component = 0) {
    const { doc, definition } = this.#resolve(from, entry);
    if (this.#active.has(entry)) throw new ArchiveError("damaged", doc.path);
    if (this.#active.size >= MAX_DEPTH || --this.budget.instances < 0) throw new LimitError(doc.path, "instances");
    const { shape, id, name, type } = definition;
    if ("points" in shape) {
      this.budget.triangles -= shape.triangles.length / 3;
      if (this.budget.triangles < 0) throw new LimitError(doc.path, "triangles");
      const bounds = placedBounds(shape, placement, doc.path);
      parts.push({ ...placement, component, document: entry.document, id, name, type, mesh: shape, bounds });
    } else {
      this.#active.add(entry);
      for (const [index, child] of shape.entries()) {
        const direct = this.#active.size === 1 ? index : component;
        this.#place(entry.document, child, compose(placement, child, doc.path), parts, direct);
      }
      this.#active.delete(entry);
    }
    return definition;
  }

  items() {
    const model = this.documents.get(this.source.model);
    if (!model) throw new ArchiveError("damaged", this.source.model);
    return model.items.map((item, index): BuildItem => {
      const parts: PlacedPart[] = [];
      const { name, shape } = this.#place(this.source.model, item, item, parts);
      const components = "points" in shape ? [item] : shape;
      return { ...item, name, index, components, parts };
    });
  }
}

interface ReadLimits extends Limits {
  readonly geometry?: Partial<typeof GEOMETRY_LIMITS>;
  readonly build?: Partial<typeof BUILD_LIMITS>;
  readonly paint?: Partial<typeof FACE_LIMITS>;
}

interface ReadOptions {
  /** The owning editor validates this entry for an otherwise empty build. */
  readonly emptyBuildMetadata?: string;
}

function refusal(error: unknown): Exclude<ReadThreeMf, { status: "ready" }> {
  if (!(error instanceof ArchiveError)) throw error;
  if (error.reason === "too-large") {
    return { status: error.reason, at: error.path, limit: error instanceof LimitError ? error.limit : "file" };
  }
  return { status: error.reason, at: error.path };
}

export async function readThreeMf(file: Blob, limits?: ReadLimits, options?: ReadOptions): Promise<ReadThreeMf> {
  const budget = { ...GEOMETRY_LIMITS, ...limits?.geometry };
  const paint = { ...FACE_LIMITS, ...limits?.paint };
  const documents = new Map<string, ModelDocument>();
  try {
    const source = await readPackage(
      file,
      async (archive, name, path) => {
        documents.set(name, await readDocument(archive, name, path, budget, paint));
      },
      limits,
    );
    const items = new Build(source, documents, { ...BUILD_LIMITS, ...limits?.build }).items();
    const emptyEditor = options?.emptyBuildMetadata !== undefined && source.metadata.has(options.emptyBuildMetadata);
    if (!items.length && !emptyEditor && ![...source.paths.keys()].some((path) => path.endsWith(".gcode"))) {
      throw new ArchiveError("damaged", source.model);
    }
    return { status: "ready", ...source, items, documents };
  } catch (error) {
    return refusal(error);
  }
}
