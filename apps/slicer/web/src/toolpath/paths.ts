import { type DrawLines, PURPOSES, type Purpose, TOOLPATH_LAYERS, TOOLPATH_SEGMENTS } from "./format";
import type { Segment } from "./motion";

const SEGMENT_FLOATS = 6;
const LAYER_EPSILON_MM = 0.000001;

class PurposeLines {
  #points = new Float32Array(0);
  readonly #ends = new Uint32Array(TOOLPATH_LAYERS);
  #count = 0;

  add([from, to]: Segment) {
    const start = this.#count * SEGMENT_FLOATS;
    if (start === this.#points.length) {
      const points = new Float32Array(Math.min(TOOLPATH_SEGMENTS * SEGMENT_FLOATS, Math.max(384, start * 2)));
      points.set(this.#points);
      this.#points = points;
    }
    this.#points.set(from, start);
    this.#points.set(to, start + 3);
    this.#count++;
  }

  endLayer(layer: number) {
    this.#ends[layer] = this.#count;
  }

  finish(purpose: Purpose, layers: number): DrawLines | undefined {
    if (!this.#count) return;
    return {
      purpose,
      points: this.#points.slice(0, this.#count * SEGMENT_FLOATS),
      ends: this.#ends.slice(0, layers),
    };
  }
}

export class Paths {
  readonly #heights: number[] = [];
  readonly #lines = new Map(PURPOSES.map((purpose) => [purpose, new PurposeLines()]));
  #segments = 0;

  #endLayer() {
    for (const lines of this.#lines.values()) lines.endLayer(this.#heights.length - 1);
  }

  add(segment: Segment, purpose: Purpose) {
    if (this.#segments >= TOOLPATH_SEGMENTS) return "toolpath-large";
    const z = segment[1][2];
    const prior = this.#heights.at(-1);
    if (prior === undefined || z > prior + LAYER_EPSILON_MM) {
      if (this.#heights.length >= TOOLPATH_LAYERS) return "toolpath-large";
      if (prior !== undefined) this.#endLayer();
      this.#heights.push(z);
    } else if (z < prior - LAYER_EPSILON_MM) return "toolpath-unsupported";
    this.#lines.get(purpose)?.add(segment);
    this.#segments++;
    return undefined;
  }

  finish() {
    if (!this.#segments) return;
    this.#endLayer();
    const layers = this.#heights.length;
    const lines: DrawLines[] = [];
    for (const [purpose, values] of this.#lines) {
      const line = values.finish(purpose, layers);
      if (line) lines.push(line);
    }
    return { heights: new Float64Array(this.#heights), lines };
  }
}
