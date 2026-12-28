import type { Model, Picked } from "./parts";

/** A flat, drawn face can supply a plane. Curved faces and saved-only meshes cannot. */
export function flatFace(models: readonly Model[], part: Picked | undefined) {
  if (part?.kind !== "face") return undefined;
  const model = models.find(({ id }) => id === part.body);
  if (!model || model.isHidden) return undefined;
  const form = model.parts?.forms[part.index];
  const face = model.parts?.topology.faces[part.index];
  return form?.kind === "flat" && face ? { normal: form.normal, point: face.centre } : undefined;
}
