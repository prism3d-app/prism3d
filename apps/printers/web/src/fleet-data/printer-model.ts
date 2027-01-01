export type Drawing = "toolchanger" | "single" | "enclosed" | "open-frame" | "open-toolchanger";

export type PrinterModel = {
  id: string;
  name: string;
  /** The name in the model list, where it is listed under its brand. */
  title?: string;
  brand?: string | null;
  description: string;
  protocol: string;
  drawing: Drawing;
};
