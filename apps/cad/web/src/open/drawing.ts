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
  | { readonly type: "drawn"; readonly status: "too-large" | "unavailable" };

interface Delivery {
  readonly send: (message: Drawn) => void;
  readonly onFault: (error: unknown) => void;
}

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

  publish(bodies: readonly ResultBody[], { send, onFault }: Delivery) {
    const message = this.next(bodies);
    if (!message) return;
    try {
      // The buffers also back saving and draft persistence. The worker clones, not transfers.
      send(message);
    } catch (error) {
      this.#last = undefined;
      this.#previous = new Map();
      this.#refused = false;
      onFault(error);
      send({ type: "drawn", status: "unavailable" });
    }
  }

  next(bodies: readonly ResultBody[]): Drawn | undefined {
    if (bodies === this.#last) return undefined;
    const hasLast = this.#last !== undefined;
    this.#last = bodies;
    if (!fitsScene(bodies.map(({ mesh }) => ({ geometry: mesh })))) {
      if (this.#refused) return undefined;
      this.#refused = true;
      this.#previous = new Map();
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

function isDrawMesh(value: unknown): value is Mesh {
  return isRecord(value) && value["points"] instanceof Float32Array && value["triangles"] instanceof Uint32Array;
}

function checkedBody(value: unknown, previous: ReadonlyMap<string, ViewBody>): ViewBody | null {
  if (!isRecord(value) || !isBodyId(value["id"])) return null;
  const id = value["id"];
  const mesh = value["mesh"];
  if (mesh === undefined) return previous.get(id) ?? null;
  // Structured clone preserves shared mesh objects within a packet; keep that identity for GPU reuse.
  return isDrawMesh(mesh) ? { id: bodyId(id), geometry: mesh } : null;
}

function checkedBodies(rows: readonly unknown[], prior: readonly ViewBody[]) {
  const previous = new Map<string, ViewBody>(prior.map((body) => [body.id, body]));
  const next = new Map<string, ViewBody>();
  for (const row of rows) {
    const body = checkedBody(row, previous);
    if (!body || next.has(body.id)) return null;
    next.set(body.id, body);
  }
  return [...next.values()];
}

/** The viewport's draw data stay separate from frequently updated design metadata. */
export class DrawStore {
  #bodies: readonly ViewBody[] = [];
  /** By ID, so a body stays hidden when it is built again or comes back with an undo. */
  readonly #hidden = new Set<string>();
  #seen: readonly ViewBody[] = [];
  #status: Drawn["status"] | "invalid" = "ready";

  /** The hidden ones too, each marked. The list stays the same object until something changes. */
  get bodies() {
    return this.#seen;
  }

  isHidden(id: string) {
    return this.#hidden.has(id);
  }

  /** Only the view changes. The design knows nothing of it. */
  setHidden(id: string, isHidden: boolean) {
    if (isHidden) this.#hidden.add(id);
    else this.#hidden.delete(id);
    this.#look();
  }

  #look() {
    const isAnyHidden = this.#bodies.some(({ id }) => this.#hidden.has(id));
    this.#seen = isAnyHidden
      ? this.#bodies.map((body) => (this.#hidden.has(body.id) ? { ...body, visible: false } : body))
      : this.#bodies;
  }

  get status() {
    return this.#status;
  }

  clear() {
    this.#bodies = [];
    this.#hidden.clear();
    this.#look();
    this.#status = "ready";
  }

  receive(value: unknown) {
    this.#status = this.#apply(value);
    if (this.#status === "unavailable" || this.#status === "too-large") this.#bodies = [];
    this.#look();
  }

  #apply(value: unknown) {
    if (!isRecord(value)) return "invalid";
    if (value["status"] === "too-large" || value["status"] === "unavailable") return value["status"];
    const rows: unknown = value["bodies"];
    if (value["status"] !== "ready" || !Array.isArray(rows)) return "invalid";
    const next = checkedBodies(rows, this.#bodies);
    if (!next) return "invalid";
    this.#bodies = next;
    return "ready";
  }
}
