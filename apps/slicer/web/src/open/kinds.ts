import { fileExtension, libraryEditorChoices, slicerModelExtensions } from "@prism3d/shared/library";

/** Model inputs are separate from saved toolpaths, which never go through the model reader. */
export const MODEL_EXTENSIONS = slicerModelExtensions;
export const TOOLPATH_EXTENSIONS = ["gcode", "bgcode"] as const;
export const LIBRARY_EXTENSIONS = libraryEditorChoices.slicer.extensions;

export function isTextToolpath(name: string) {
  return fileExtension(name) === "gcode";
}

export { fileExtension };
