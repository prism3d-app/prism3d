/** Formats with a model reader. Toolpaths are recognized on device open, but aren't editable inputs. */
export const MODEL_EXTENSIONS = ["3mf", "stl", "step", "stp", "cad"] as const;
export const TOOLPATH_EXTENSIONS = ["gcode", "bgcode"] as const;

export function fileExtension(name: string) {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}
