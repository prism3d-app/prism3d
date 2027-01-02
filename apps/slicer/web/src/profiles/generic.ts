import { isRecord } from "@prism3d/shared/cad/shape";
import type { EditorState } from "../open/editor-history";
import type { CatalogModel, CatalogNozzle } from "../physical-target/catalog";
import { type PhysicalTargetSelection, targetModel, targetOption } from "../physical-target/selection";
import data from "./defaults.json";
import { type PrintSetup, savedBase } from "./snapshot";

const profiles: Readonly<Record<string, unknown>> = data.profiles;
export const materials: readonly string[] = [...new Set(data.defaults.map((row) => row.materialId))].sort();
export const notices = Object.entries(data.notices);

/** A nominal diameter is a choice in its own right, not a claim that a listed part is fitted. */
export function nozzleChoices(printer: CatalogModel): readonly CatalogNozzle[] {
  const rows = data.defaults.filter((row) => row.printerId === printer.id);
  const sizes = new Map(rows.map((row) => [row.nozzleMicrons, row.processId]));
  const nominal = [...sizes].flatMap(([diameterMicrons, id]) => {
    const process = profiles[id];
    const settings = isRecord(process) && process["settings"];
    const speed = isRecord(settings) && settings["speed.outer-wall"];
    const indexed = isRecord(speed) && speed["mode"] === "indexed";
    return (indexed ? ["standard", "high-flow"] : [null]).map((flow) => ({
      id: `diameter:${diameterMicrons}${flow ? `:${flow}` : ""}`,
      name: flow ? `Diameter only · ${flow}` : "Diameter only",
      diameterMicrons,
      material: null,
      flow,
    }));
  });
  return [...nominal, ...printer.nozzles];
}

export function selectedNozzle(target: PhysicalTargetSelection | null) {
  // A saved diameter remains meaningful even if this release no longer lists that setup.
  const nominal = /^diameter:([1-9]\d{0,4})(?::(standard|high-flow))?$/.exec(target?.nozzleId ?? "");
  if (nominal && target?.nozzleId) {
    const flow = nominal[2] ?? null;
    return {
      id: target.nozzleId,
      name: flow ? `Diameter only · ${flow}` : "Diameter only",
      diameterMicrons: Number(nominal[1]),
      material: null,
      flow,
    };
  }
  const printer = targetModel(target?.modelId);
  return targetOption(printer?.nozzles, target?.nozzleId);
}

export function matchingBase(target: PhysicalTargetSelection | null, setup: PrintSetup | undefined) {
  const base = savedBase(setup);
  if (!base || base.match.printerId !== target?.modelId) return;
  if (base.match.nozzleMicrons !== selectedNozzle(target)?.diameterMicrons) return;
  return base;
}

export function genericSetup(target: PhysicalTargetSelection | null, materialId: string): PrintSetup {
  const diameter = selectedNozzle(target)?.diameterMicrons;
  const match = data.defaults.find(
    (row) => row.printerId === target?.modelId && row.nozzleMicrons === diameter && row.materialId === materialId,
  );
  if (!match) return { materialId, snapshot: null };
  const { machineId, filamentId, processId } = match;
  const snapshot = JSON.stringify([
    data.reference,
    data.manifestSha256,
    match,
    profiles[machineId],
    profiles[filamentId],
    profiles[processId],
  ]);
  return Object.freeze({ materialId, snapshot });
}

function hasExceptions(state: EditorState) {
  return (
    Object.keys(state.draftProcess).length > 0 ||
    state.plates.some((plate) => plate.draftProcess || plate.draftParts?.length)
  );
}

export function changeMaterial(state: EditorState, material: string) {
  if (hasExceptions(state) || (material && !materials.includes(material))) return;
  const printSetup = material ? Object.freeze(genericSetup(state.physicalTarget, material)) : undefined;
  if (state.printSetup?.materialId === printSetup?.materialId) return;
  const affected = state.plates.filter((p) => !p.plan?.selection).map((p) => p.id);
  return { after: { ...state, printSetup }, affected };
}

/** Only a deliberate change of printer, diameter or material can start a new base. */
export function forHardware(state: EditorState, target: PhysicalTargetSelection | null) {
  const saved = state.printSetup;
  if (!saved || hasExceptions(state) || matchingBase(target, saved)) return saved;
  const before = state.physicalTarget;
  if (before?.modelId === target?.modelId && before?.nozzleId === target?.nozzleId) return saved;
  return genericSetup(target, saved.materialId);
}
