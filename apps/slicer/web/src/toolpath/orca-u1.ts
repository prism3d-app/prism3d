import { commandText } from "./block";
import type { ToolpathFailure } from "./format";

export type ReadLine = (line: string) => ToolpathFailure | undefined;

type Section = "header" | "startup" | "plan" | "shutdown" | "trailing";
type LayerHook = "none" | "reset" | "timelapse" | "defect" | "stats";

const UNSUPPORTED = "toolpath-unsupported";
const START = "; EXECUTABLE_BLOCK_START";
const END = "; EXECUTABLE_BLOCK_END";
const MODES = ["G90", "G21", "M83"] as const;
const PREAMBLE = [...MODES, "; Filament gcode"];
const SHUTDOWN = ["PRINT_END", "TIMELAPSE_STOP"];

const planCommand = /^(?:G1|M73|M106|M107|M140)(?:[ \t]|$)/;
const progressCommand = /^M73(?:[ \t]|$)/;
const stats = /^SET_PRINT_STATS_INFO TOTAL_LAYER=[0-9]+ CURRENT_LAYER=[0-9]+$/;
const object = /^EXCLUDE_OBJECT_(?:START|END) NAME=[A-Za-z0-9_.-]+$/;
const velocity =
  /^SET_VELOCITY_LIMIT ACCEL=[0-9]+(?:\.[0-9]+)? ACCEL_TO_DECEL=[0-9]+(?:\.[0-9]+)? MINIMUM_CRUISE_RATIO=[0-9]+(?:\.[0-9]+)?$/;

/**
 * Reads the slicer-authored plan, not the machine program. Its caller must already
 * have a verified server result from the checksum-pinned Orca 2.5.5 stock U1
 * tuple (0.4 nozzle, 0.20 Standard, one Generic PLA, Textured PEI, no overrides). A header,
 * filename or matching-looking G-code is not proof of that origin.
 *
 * See docs/development/orca-u1-qualification.md. The checked native STL and
 * prepared 3MF both reassert millimeters, absolute XYZ and relative E after
 * the opaque startup. Vendor purge, homing, calibration and shutdown are not
 * drawn. The named layer hooks are omitted only at their authored locations;
 * the renderer does not infer their effects on firmware state.
 */
export class OrcaU1Plan {
  #section: Section = "header";
  #preambleLines = 0;
  #shutdownLines = 0;
  #hook: LayerHook = "none";

  constructor(private readonly draw: ReadLine) {}

  get complete() {
    return this.#section === "trailing";
  }

  line(line: string): ReturnType<ReadLine> {
    const code = commandText(line);
    switch (this.#section) {
      case "header":
        if (line === START) this.#section = "startup";
        return code ? UNSUPPORTED : undefined;
      case "startup":
        return this.#startup(line, code);
      case "plan":
        return this.#plan(line, code);
      case "shutdown":
        return this.#shutdown(line, code);
      case "trailing":
        return code || line === START || line === END ? UNSUPPORTED : undefined;
    }
  }

  #startup(line: string, code: string): ReturnType<ReadLine> {
    if (line === START || line === END || line === ";LAYER_CHANGE") return UNSUPPORTED;
    if (!this.#readPreamble(code || line)) return;
    this.#section = "plan";
    for (const mode of MODES) {
      const status = this.draw(mode);
      if (status) return status;
    }
    return undefined;
  }

  #readPreamble(token: string) {
    if (token === PREAMBLE[this.#preambleLines]) this.#preambleLines++;
    else this.#preambleLines = token === MODES[0] ? 1 : 0;
    return this.#preambleLines === PREAMBLE.length;
  }

  #plan(line: string, code: string): ReturnType<ReadLine> {
    if (!code) return this.#planComment(line);
    if (this.#hook !== "none") return this.#layerHook(code);
    if (planCommand.test(code)) return this.draw(line);
    return object.test(code) || velocity.test(code) ? undefined : UNSUPPORTED;
  }

  #planComment(line: string): ReturnType<ReadLine> {
    switch (line) {
      case START:
      case END:
        return UNSUPPORTED;
      case ";LAYER_CHANGE":
        return this.#hook === "none" ? undefined : UNSUPPORTED;
      case ";BEFORE_LAYER_CHANGE":
      case ";AFTER_LAYER_CHANGE":
        if (this.#hook !== "none") return UNSUPPORTED;
        this.#hook = line === ";BEFORE_LAYER_CHANGE" ? "reset" : "stats";
        return;
      case ";TYPE:Custom":
        if (this.#hook !== "none") return UNSUPPORTED;
        this.#section = "shutdown";
        return;
      default:
        return this.draw(line);
    }
  }

  #layerHook(code: string): ReturnType<ReadLine> {
    switch (this.#hook) {
      case "reset":
        if (code !== "G92 E0") return UNSUPPORTED;
        this.#hook = "timelapse";
        return this.draw(code);
      case "timelapse":
        if (code !== "TIMELAPSE_TAKE_FRAME") return UNSUPPORTED;
        this.#hook = "defect";
        return;
      case "defect":
        if (code !== "DEFECT_DETECTION_DETECT") return UNSUPPORTED;
        break;
      case "stats":
        if (!stats.test(code)) return UNSUPPORTED;
        break;
      case "none":
        return UNSUPPORTED;
    }
    this.#hook = "none";
    return undefined;
  }

  #shutdown(line: string, code: string): ReturnType<ReadLine> {
    if (!code) return this.#shutdownComment(line);
    const expected = SHUTDOWN[this.#shutdownLines];
    if (expected === undefined) return progressCommand.test(code) ? this.draw(line) : UNSUPPORTED;
    if (code !== expected) return UNSUPPORTED;
    this.#shutdownLines++;
    return undefined;
  }

  #shutdownComment(line: string): ReturnType<ReadLine> {
    switch (line) {
      case START:
      case ";LAYER_CHANGE":
      case ";TYPE:Custom":
        return UNSUPPORTED;
      case END:
        if (this.#shutdownLines !== SHUTDOWN.length) return UNSUPPORTED;
        this.#section = "trailing";
        return;
      default:
        return;
    }
  }
}
