import type { BrowserRuntime } from "@prism3d/shared/runtime";
import type { OpenDesign } from "../../open/open-design";

export async function cadScreen(runtime: BrowserRuntime, design: OpenDesign | undefined) {
  try {
    const screen = await runtime.place("cad", design ? "cad-editor" : "cad-start");
    const canSave = Boolean(runtime.session && runtime.apiBase("projects"));
    return Object.assign(screen, design ? { runtime, design, canSave } : { runtime });
  } catch (error) {
    console.error(error);
    return undefined;
  }
}
