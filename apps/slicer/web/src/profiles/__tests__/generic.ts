import type { EditorDocument } from "../../open/editor-document";

export const a1 = { modelId: "bambu-a1", nozzleId: "diameter:400", surfaceId: null };

export function useGeneric(model: Pick<EditorDocument, "setPhysicalTarget" | "selectMaterial">) {
  model.setPhysicalTarget(a1);
  if (!model.selectMaterial("pla")) throw new Error("Missing Generic PLA setup");
}
