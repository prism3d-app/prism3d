/** Model inputs are separate from saved toolpaths, which never go through the model reader. */
export const MODEL_EXTENSIONS = ["3mf", "stl", "step", "stp", "cad"] as const;
export const TOOLPATH_EXTENSIONS = ["gcode", "bgcode"] as const;
export const LIBRARY_EXTENSIONS = [...MODEL_EXTENSIONS, "gcode"] as const;

export function isTextToolpath(name: string) {
  return fileExtension(name) === "gcode";
}

export function fileExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}
