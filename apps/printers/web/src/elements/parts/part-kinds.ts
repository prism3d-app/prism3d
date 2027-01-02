import type { PartKind } from "./individual-api";

const printHours = "Print hours";
const fittedHours = "Hours on a printer";

export const partKinds = {
  nozzle: {
    label: "Nozzle",
    wear: "Print hours, filament weight and estimated abrasive length",
    position: "Left toolhead nozzle",
  },
  hotend: { label: "Hotend", wear: printHours, position: "Left hotend" },
  plate: { label: "Plate", wear: "Prints on each side", position: "Bed" },
  toolhead: { label: "Toolhead", wear: printHours, position: "Toolhead 1" },
  extruder: { label: "Extruder", wear: printHours, position: "Extruder 1" },
  material_system: { label: "Material system", wear: printHours, position: "Material system 1" },
  add_on: { label: "Add-on", wear: fittedHours, position: "Part cooling fan duct" },
  other: { label: "Something else", wear: fittedHours, position: "Rear mount" },
} as const satisfies Record<PartKind, { label: string; wear: string; position: string }>;

export function isPartKind(value: string): value is PartKind {
  return Object.hasOwn(partKinds, value);
}

export function suggestsPosition(kind: PartKind, occupant: PartKind) {
  return (
    kind === occupant ||
    (kind === "toolhead" && occupant === "extruder") ||
    (kind === "extruder" && occupant === "toolhead")
  );
}
