import type { FittedPrinter } from "../../fleet-data/fitted-parts";
import type { ListedPart, Place } from "./individual-api";
import { samePlace } from "./individual-view";
import { partKinds } from "./part-kinds";

type Position = Extract<Place, { kind: "printer" }>;

export type PlateChoices = {
  readonly place: Position;
  readonly current: ListedPart | undefined;
  readonly stock: readonly ListedPart[];
};

export function fittedOn(parts: readonly ListedPart[], printer: FittedPrinter) {
  return parts.filter(({ place }) => place.kind === "printer" && place.printer_id === printer.id);
}

/** Reuse the recorded fitting point, never replace a non-plate or pick an arbitrary plate. */
export function plateChoices(parts: readonly ListedPart[], printer: FittedPrinter): PlateChoices | undefined {
  const plates = fittedOn(parts, printer).filter(({ details }) => details.kind === "plate");
  if (plates.length > 1) return undefined;
  const current = plates[0];
  const place: Position =
    current?.place.kind === "printer"
      ? current.place
      : { kind: "printer", printer_id: printer.id, position: partKinds.plate.position };
  if (!current && parts.some((part) => samePlace(part.place, place))) return undefined;
  return { place, current, stock: parts.filter((part) => availablePlate(part, printer.model)) };
}

function availablePlate({ details, place }: ListedPart, model: string) {
  if (details.kind !== "plate" || (place.kind !== "holding" && place.kind !== "shelf")) return false;
  const fit = details.fit;
  return fit.kind !== "models" || fit.models.includes(model);
}

export function returnTo(part: ListedPart) {
  return part.return_shelf ?? "Holding";
}
