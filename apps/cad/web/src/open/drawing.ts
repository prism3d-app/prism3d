import type { Mesh, ResultBody } from "@prism3d/shared/cad/result";
import { isBodyId, isRecord } from "@prism3d/shared/cad/shape";
import { bodyId, fitsScene, type ViewBody } from "@prism3d/shared/viewport";
import type { BuiltBody } from "../build/builder";
import type { Parts } from "../select/parts";
import { Selection } from "../select/selection";

/** A body to draw. One from the result saved in a file has no parts, so nothing on it can be picked. */
interface PublishedBody extends ResultBody {
  readonly parts?: Parts;
}

export const drawnBody = ({ id, topology, drawing: { mesh, ...rest } }: BuiltBody): PublishedBody => ({
  id,
  mesh,
  parts: { topology, ...rest },
});

interface DrawBody {
  readonly id: string;
  /** An unchanged ID uses the geometry and parts from the last accepted packet. */
  readonly mesh?: Mesh;
  readonly parts?: Parts | undefined;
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

const fits = (bodies: readonly PublishedBody[]) => fitsScene(bodies.map(({ mesh }) => ({ geometry: mesh })));

/** A separate drawing has no IDs that rely on another packet. */
export function standaloneDrawing(bodies: readonly PublishedBody[]): Drawn {
  return fits(bodies) ? { type: "drawn", status: "ready", bodies } : { type: "drawn", status: "too-large" };
}

/** One ordered stream per worker. Send once per changed draw result, not at every design update. */
export class DrawPublication {
  #previous: ReadonlyMap<string, Mesh> = new Map();
  #last: readonly PublishedBody[] | undefined;
  #refused = false;

  publish(bodies: readonly PublishedBody[], { send, onFault }: Delivery) {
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

  next(bodies: readonly PublishedBody[]): Drawn | undefined {
    if (bodies === this.#last) return undefined;
    const hasLast = this.#last !== undefined;
    this.#last = bodies;
    if (!fits(bodies)) {
      if (this.#refused) return undefined;
      this.#refused = true;
      this.#previous = new Map();
      return { type: "drawn", status: "too-large" };
    }
    const previous = this.#previous;
    const rows = bodies.map(
      ({ id, mesh, parts }): DrawBody => (previous.get(id) === mesh ? { id } : { id, mesh, parts }),
    );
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

interface Received {
  readonly view: ViewBody;
  readonly mesh: Mesh;
  readonly parts?: Parts | undefined;
}

/** Only this version's own worker sends them, so this finds a mistake and not an attack. */
function isParts(value: unknown): value is Parts {
  return (
    isRecord(value) &&
    ["topology", "lines"].every((name) => isRecord(value[name])) &&
    ["faces", "forms"].every((name) => Array.isArray(value[name]))
  );
}

function checkedBody(value: unknown, previous: ReadonlyMap<string, Received>): Received | null {
  if (!isRecord(value)) return null;
  const { id, mesh, parts } = value;
  if (!isBodyId(id)) return null;
  if (mesh === undefined) return previous.get(id) ?? null;
  if (!isDrawMesh(mesh) || !(parts === undefined || isParts(parts))) return null;
  // Structured clone preserves shared mesh objects within a packet; keep that identity for GPU reuse.
  return { view: { id: bodyId(id), geometry: mesh }, mesh, parts };
}

function checkedBodies(rows: readonly unknown[], prior: readonly Received[]) {
  const previous = new Map<string, Received>(prior.map((body) => [body.view.id, body]));
  const next = new Map<string, Received>();
  for (const row of rows) {
    const body = checkedBody(row, previous);
    if (!body || next.has(body.view.id)) return null;
    next.set(body.view.id, body);
  }
  return [...next.values()];
}

export function isStandaloneMeshDrawing(value: unknown): value is Extract<Drawn, { status: "ready" }> {
  if (!isRecord(value) || value["type"] !== "drawn" || value["status"] !== "ready") return false;
  const rows: unknown = value["bodies"];
  if (!Array.isArray(rows)) return false;
  const bodies = checkedBodies(rows, []);
  return bodies?.every(({ parts }) => parts === undefined) ?? false;
}

/** The viewport's draw data stay separate from frequently updated design metadata. */
export class DrawStore {
  /** What the person picked in the view. It lasts as long as the design is open. */
  readonly selection = new Selection();
  #bodies: readonly Received[] = [];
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

  /** Show this body and hide the other drawn bodies, without changing their saved design. */
  showOnly(id: string) {
    for (const { view } of this.#bodies) {
      if (view.id === id) this.#hidden.delete(view.id);
      else this.#hidden.add(view.id);
    }
    this.#look();
  }

  #look() {
    this.#seen = this.#bodies.map(({ view }) => (this.#hidden.has(view.id) ? { ...view, visible: false } : view));
    this.selection.follow(
      this.#bodies.map(({ view, mesh, parts }) => ({ id: view.id, mesh, parts, isHidden: this.#hidden.has(view.id) })),
    );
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
    // A packet that was refused changes nothing.
    if (this.#status !== "invalid") this.#look();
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
