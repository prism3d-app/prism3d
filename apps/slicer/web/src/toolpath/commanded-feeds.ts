import { type Block, POSITION_UNKNOWN } from "./block";

const SECONDS_PER_MINUTE = 60;

/** Attribute only deposited G1 moves from the supported metric text projection. */
export class CommandedFeeds {
  #modalMmPerSecond = 0;
  // One entry per successful Paths.add, in file order. A missing rate makes the whole attribution unavailable.
  #rates: number[] | null = [];

  observe({ code, words }: Block) {
    if (!this.#rates) return;
    const feed = words.get("F");
    if (code === "G1" && feed !== undefined) {
      this.#modalMmPerSecond = feed / SECONDS_PER_MINUTE;
    } else if ((code === "G0" && feed !== undefined) || POSITION_UNKNOWN.has(code)) {
      // G0 and G1 may use shared or separate feeds. A position reset may also run machine-specific motion.
      // Require a new explicit G1 feed, rather than choosing a firmware interpretation.
      this.#modalMmPerSecond = 0;
    }
  }

  deposit() {
    if (this.#modalMmPerSecond === 0) this.#rates = null;
    this.#rates?.push(this.#modalMmPerSecond);
  }

  finish() {
    return this.#rates ? Float64Array.from(this.#rates) : null;
  }
}
