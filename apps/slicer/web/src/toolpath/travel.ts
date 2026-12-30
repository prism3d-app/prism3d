import { TOOLPATH_TRAVEL_SEGMENTS, type TravelLines } from "./format";
import type { Segment } from "./motion";

const FLOATS = 6;

/** Hold a bounded run until the next deposition proves which layer it belongs to. */
export class TravelPaths {
  #buffer: TravelLines | undefined;
  #length = 0;
  #committed = 0;
  #overflow = false;

  add([from, to]: Segment, layer: number | undefined) {
    if (layer !== from[2] || this.#overflow) return;
    if (Math.fround(from[0]) === Math.fround(to[0]) && Math.fround(from[1]) === Math.fround(to[1])) return;
    if (this.#length === TOOLPATH_TRAVEL_SEGMENTS) {
      this.#overflow = true;
      this.#buffer = undefined;
      return;
    }
    this.#buffer ??= {
      points: new Float32Array(FLOATS * TOOLPATH_TRAVEL_SEGMENTS),
      before: new Uint32Array(TOOLPATH_TRAVEL_SEGMENTS),
    };
    const { points } = this.#buffer;
    const start = FLOATS * this.#length++;
    points.set(from, start);
    points.set(to, start + 3);
  }

  discard() {
    this.#length = this.#committed;
  }

  anchor(ordinal: number) {
    this.#buffer?.before.fill(ordinal, this.#committed, this.#length);
    this.#committed = this.#length;
  }

  finish(): TravelLines | null {
    return this.#buffer && this.#committed
      ? {
          points: this.#buffer.points.slice(0, FLOATS * this.#committed),
          before: this.#buffer.before.slice(0, this.#committed),
        }
      : null;
  }
}
