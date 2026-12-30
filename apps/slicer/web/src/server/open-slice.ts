import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { OpenModel } from "../open/open-model";
import { ServerSlice } from "./slice";

// The page can leave and reattach to the same open model.
const sessions = new WeakMap<OpenModel, ServerSlice>();

export function serverSliceFor(runtime: BrowserRuntime, model: OpenModel) {
  const previous = sessions.get(model);
  if (previous?.runtime === runtime) return previous;
  const slice = new ServerSlice(runtime, model, model.signal);
  model.onPlateInvalidated((plate) => slice.invalidate(plate));
  model.signal.addEventListener("abort", () => slice.detach(), { once: true });
  sessions.set(model, slice);
  return slice;
}
