import type { Mesh, ResultBody } from "@prism3d/shared/cad/result";
import { isBodyId, isRecord } from "@prism3d/shared/cad/shape";
import { bodyId, fitsScene, type ViewBody } from "@prism3d/shared/viewport";

interface DrawBody {
  readonly id: string;
  /** An unchanged ID uses the geometry from the last accepted packet. */
  readonly mesh?: Mesh;
}

export type Drawn =
  | { readonly type: "drawn"; readonly status: "ready"; readonly bodies: readonly DrawBody[] }
  | { readonly type: "drawn"; readonly status: "too-large" };

function unchanged(previous: ReadonlyMap<string, Mesh>, rows: readonly DrawBody[]) {
  return (
    previous.size === rows.length &&
    [...previous.keys()].every((id, index) => rows[index]?.id === id && rows[index]?.mesh === undefined)
  );
}

/** One ordered stream per worker. Send once per changed draw result, not at every design update. */
export class DrawPublication {
  #previous: ReadonlyMap<string, Mesh> = new Map();
  #last: readonly ResultBody[] | undefined;
  #refused = false;

  next(bodies: readonly ResultBody[]): Drawn | undefined {
    if (bodies === this.#last) return undefined;
    const hasLast = this.#last !== undefined;
    this.#last = bodies;
    if (!fitsScene(bodies.map(({ mesh }) => ({ geometry: mesh })))) {
      if (this.#refused) return undefined;
      this.#refused = true;
      return { type: "drawn", status: "too-large" };
    }
    const previous = this.#previous;
    const rows = bodies.map(({ id, mesh }): DrawBody => (previous.get(id) === mesh ? { id } : { id, mesh }));
    const same = hasLast && !this.#refused && unchanged(previous, rows);
    this.#previous = new Map(bodies.map(({ id, mesh }) => [id, mesh]));
    this.#refused = false;
    if (!same) return { type: "drawn", status: "ready", bodies: rows };
    return undefined;
  }
}

function checkedBody(value: unknown, previous: ReadonlyMap<string, ViewBody>): ViewBody | null {
  if (!isRecord(value) || !isBodyId(value["id"])) return null;
  const id = value["id"];
  const mesh = value["mesh"];
  if (mesh === undefined) return previous.get(id) ?? null;
  if (!isRecord(mesh) || !(mesh["points"] instanceof Float32Array) || !(mesh["triangles"] instanceof Uint32Array)) {
    return null;
  }
  return { id: bodyId(id), geometry: { points: mesh["points"], triangles: mesh["triangles"] } };
}

/** The viewport's draw data stay separate from frequently updated design metadata. */
export class DrawStore {
  #bodies: readonly ViewBody[] = [];
  #status: "ready" | "invalid" | "too-large" = "ready";

  get bodies() {
    return this.#bodies;
  }

  get status() {
    return this.#status;
  }

  clear() {
    this.#bodies = [];
    this.#status = "ready";
  }

  receive(value: unknown) {
    this.#status = this.#apply(value);
  }

  #apply(value: unknown) {
    if (!isRecord(value)) return "invalid";
    if (value["status"] === "too-large") return "too-large";
    const rows: unknown = value["bodies"];
    if (value["status"] !== "ready" || !Array.isArray(rows)) return "invalid";
    const previous = new Map<string, ViewBody>(this.#bodies.map((body) => [body.id, body]));
    const next = new Map<string, ViewBody>();
    for (const row of rows) {
      const body = checkedBody(row, previous);
      if (!body || next.has(body.id)) return "invalid";
      next.set(body.id, body);
    }
    this.#bodies = [...next.values()];
    return "ready";
  }
}
