import type { QualifiedTag } from "sax";
import { type Archive, ArchiveError } from "../archive";
import type { FaceBudget } from "./attributes";
import { type Budget, integer, type Mesh, meshReader, spend } from "./geometry";
import { required, target } from "./package";
import { type Instance, instance, PRODUCTION } from "./placement";
import { expandedName, xmlReader } from "./xml";

const CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";

function metadataName(tag: QualifiedTag, path: string) {
  const name = required(tag, "name", path);
  const separator = name.indexOf(":");
  if (separator < 1) return name;
  const namespace = tag.ns[name.slice(0, separator)];
  return namespace ? expandedName(namespace, name.slice(separator + 1)) : name;
}

const millimeters = new Map([
  ["micron", 0.001],
  ["millimeter", 1],
  ["centimeter", 10],
  ["inch", 25.4],
  ["foot", 304.8],
  ["meter", 1000],
]);

export interface ObjectDefinition {
  readonly id: number;
  readonly name: string | null;
  readonly type: string;
  readonly shape: Mesh | readonly Instance[];
}

export interface ModelDocument {
  readonly path: string;
  readonly objects: ReadonlyMap<number, ObjectDefinition>;
  readonly items: readonly Instance[];
  readonly metadata: ReadonlyMap<string, string>;
  readonly unsupported: ReadonlySet<string>;
}

const parent = new Map([
  ["model", ""],
  ["metadata", "model"],
  ["resources", "model"],
  ["object", "resources"],
  ["mesh", "object"],
  ["vertices", "mesh"],
  ["vertex", "vertices"],
  ["triangles", "mesh"],
  ["triangle", "triangles"],
  ["components", "object"],
  ["component", "components"],
  ["build", "model"],
  ["item", "build"],
]);

class ModelReader {
  readonly faceTags = true;
  readonly objects = new Map<number, ObjectDefinition>();
  readonly items: Instance[] = [];
  readonly metadata = new Map<string, string>();
  readonly unsupported = new Set<string>();
  readonly #stack: string[] = [];
  #scale = 1;
  #skipping = 0;
  #field = "";
  #text = "";
  #object: { id: number; name: string | null; type: string } | null = null;
  #mesh: ReturnType<typeof meshReader> | null = null;
  #components: Instance[] | null = null;
  #resources = false;
  #build = false;

  constructor(
    readonly name: string,
    readonly path: string,
    readonly budget: Budget,
    readonly paint: FaceBudget,
  ) {}

  #invalid(): never {
    throw new ArchiveError("damaged", this.path);
  }

  #unsupported(name: string) {
    if (this.unsupported.has(name)) return;
    spend(this.budget, "annotations", this.path);
    spend(this.budget, "metadata", this.path, name.length);
    this.unsupported.add(name);
  }

  #start(tag: QualifiedTag) {
    const scale = millimeters.get(tag.attributes["unit"]?.value ?? "millimeter");
    if (!scale) this.#invalid();
    this.#scale = scale;
    const extensions = tag.attributes["requiredextensions"]?.value;
    for (const prefix of extensions?.trim().split(/\s+/) ?? []) {
      if (tag.ns[prefix] !== PRODUCTION) {
        this.#unsupported(`xmlns:${prefix}`);
      }
    }
  }

  #definition(tag: QualifiedTag) {
    spend(this.budget, "objects", this.path);
    const id = integer(tag, "id", this.path, 1);
    if (this.objects.has(id)) this.#invalid();
    const name = tag.attributes["name"]?.value ?? null;
    const type = tag.attributes["type"]?.value ?? "model";
    spend(this.budget, "metadata", this.path, (name?.length ?? 0) + type.length);
    this.#object = { id, name, type };
    if (type !== "model") this.#unsupported(`object:${type}`);
    if (tag.attributes["pid"]) this.#unsupported("object:pid");
  }

  #shape(tag: QualifiedTag) {
    if (this.#components || this.#mesh) this.#invalid();
    if (tag.local === "components") this.#components = [];
    else this.#mesh = meshReader(this.path, this.budget, this.#scale, this.paint);
  }

  #instance(tag: QualifiedTag) {
    spend(this.budget, "instances", this.path);
    const entry = instance(tag, this.name, this.path, this.#scale);
    if (tag.local === "component") this.#components?.push(entry);
    else this.items.push(entry);
  }

  #geometry(tag: QualifiedTag) {
    const kind = tag.local;
    if (kind === "object") this.#definition(tag);
    else if (kind === "components" || kind === "mesh") this.#shape(tag);
    else if (kind === "vertex") this.#mesh?.vertex(tag);
    else if (kind === "triangle") this.#mesh?.triangle(tag);
    else if (kind === "component" || kind === "item") this.#instance(tag);
  }

  #section(tag: QualifiedTag) {
    if (tag.local === "model") this.#start(tag);
    else if (tag.local === "resources") {
      if (this.#resources) this.#invalid();
      this.#resources = true;
    } else if (tag.local === "build") {
      if (this.#build || !this.#resources) this.#invalid();
      this.#build = true;
    } else if (tag.local === "metadata") {
      this.#field = metadataName(tag, this.path);
      spend(this.budget, "metadata", this.path, this.#field.length);
      spend(this.budget, "annotations", this.path);
    } else this.#geometry(tag);
  }

  #checkPaths(tag: QualifiedTag) {
    if (tag.local === "triangle" || tag.local === "vertex") return;
    for (const field of Object.values(tag.attributes)) {
      if (field.local === "path") target(field.value, "", this.path);
    }
  }

  open(tag: QualifiedTag) {
    this.#checkPaths(tag);
    if (this.#skipping) {
      this.#skipping++;
      return;
    }
    const container = this.#stack.at(-1) ?? "";
    if (tag.uri !== CORE || !parent.has(tag.local)) {
      if (!container) this.#invalid();
      this.#unsupported(tag.name);
      this.#skipping++;
      return;
    }
    if (container !== parent.get(tag.local)) this.#invalid();
    this.#section(tag);
    this.#stack.push(tag.local);
  }

  text(value: string) {
    if (this.#skipping) return;
    if (this.#field) {
      spend(this.budget, "metadata", this.path, value.length);
      this.#text += value;
    } else if (value.trim()) this.#invalid();
  }

  close() {
    if (this.#skipping) {
      this.#skipping--;
      return;
    }
    const tag = this.#stack.pop();
    if (tag === "metadata") {
      this.metadata.set(this.#field, this.#text);
      this.#field = this.#text = "";
    } else if (tag === "object") {
      const shape = this.#mesh?.finish() ?? this.#components;
      if (!this.#object || !shape || this.#components?.length === 0) this.#invalid();
      this.objects.set(this.#object.id, { ...this.#object, shape });
      this.#mesh = this.#components = this.#object = null;
    }
  }
}

export async function readDocument(
  archive: Archive,
  name: string,
  path: string,
  budget: Budget,
  paint: FaceBudget,
): Promise<ModelDocument> {
  const model = new ModelReader(name, path, budget, paint);
  const reader = xmlReader(path, model);
  await archive.scan(path, reader.write);
  reader.end();
  return model;
}
