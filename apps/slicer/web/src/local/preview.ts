import type { EditorPlateId } from "../open/editor-document";
import type { PlatePlans } from "../open/plate-plans";
import { TOOLPATH_BYTES } from "../toolpath/format";
import { type PreviewResult, parsePreview } from "../toolpath/preview";
import type { LocalSlice } from "./plate";

interface Active {
  readonly read: AbortController;
  readonly slice: LocalSlice;
  result: { readonly status: "opening" } | PreviewResult;
}

/** One preview per open model. Closing the preview leaves the SDK download usable. */
export class LocalPreview {
  #active: Active | undefined;

  constructor(
    private readonly plans: PlatePlans,
    private readonly changed: () => void,
  ) {}

  result(plate: EditorPlateId) {
    const active = this.#active;
    return active?.slice.belongsTo(this.plans, plate) && active.slice.current() ? active.result : undefined;
  }

  async open(plate: EditorPlateId, slice: LocalSlice) {
    if (!slice.belongsTo(this.plans, plate) || !slice.current()) return;
    this.#active?.read.abort();
    const read = new AbortController();
    const active: Active = { read, slice, result: { status: "opening" } };
    this.#active = active;
    // Keep watching even after parsing: the displayed packet has the same lifetime as the slice.
    slice.signal.addEventListener("abort", () => this.close(), { signal: read.signal, once: true });
    this.changed();
    const result = await readSlice(slice, read.signal);
    if (this.#active !== active || !slice.current()) return;
    active.result = result;
    this.changed();
  }

  close() {
    this.#active?.read.abort();
    this.#active = undefined;
    this.changed();
  }
}

function readSlice({ file, result }: LocalSlice, signal: AbortSignal): PreviewResult | Promise<PreviewResult> {
  if (result.recipe.selection.format !== "gcode") return { status: "toolpath-unsupported" };
  if (file.size > TOOLPATH_BYTES) return { status: "toolpath-large" };
  return parsePreview(file, signal);
}
