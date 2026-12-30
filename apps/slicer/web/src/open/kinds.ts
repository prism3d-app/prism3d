import { fileExtension, libraryEditorChoices, slicerModelExtensions } from "@prism3d/shared/library";

/** Model inputs and supported text toolpaths use separate workers. */
export const MODEL_EXTENSIONS = slicerModelExtensions;
export const TOOLPATH_EXTENSIONS = ["gcode", "bgcode"] as const;
export const LIBRARY_EXTENSIONS = libraryEditorChoices.slicer.extensions;

export function isTextToolpath(name: string) {
  return fileExtension(name) === "gcode";
}

export { fileExtension };
