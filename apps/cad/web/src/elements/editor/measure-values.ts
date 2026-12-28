import type { MeasureValue } from "../../../../../../shared/web/src/viewport/measure-panel";
import type { Measurement } from "../../build/measurement";
import type { Units } from "../../design/design";
import { unitInMillimetres } from "../../section/plane";

const number = new Intl.NumberFormat("en", { maximumSignificantDigits: 8 }).format;

/** Keep kernel units out of the panel. Copy uses exactly what the user sees. */
export function measureValues(reading: Measurement, units: Units): readonly MeasureValue[] {
  const scale = unitInMillimetres(units);
  const length = (label: string, mm: number): MeasureValue => ({ label, text: `${number(mm / scale)} ${units}` });
  const round = (mm: number | undefined) =>
    mm === undefined ? [] : [length("Radius", mm), length("Diameter", mm * 2)];
  switch (reading.kind) {
    case "body": {
      const size = reading.sizeMm.map((mm) => number(mm / scale)).join(" × ");
      const volume = units === "in" ? reading.volumeMm3 / scale ** 3 : reading.volumeMm3 / 1000;
      return [
        { label: "Size", text: `${size} ${units}` },
        { label: "Volume", text: `${number(volume)} ${units === "in" ? "in" : "cm"}³` },
      ];
    }
    case "face":
      return [...round(reading.radiusMm), { label: "Area", text: `${number(reading.areaMm2 / scale ** 2)} ${units}²` }];
    case "length":
      return [length("Length", reading.mm), ...round(reading.radiusMm)];
    case "distance":
      return [
        length("Shortest distance", reading.mm),
        ...(reading.degrees === undefined ? [] : [{ label: "Angle", text: `${number(reading.degrees)}°` }]),
      ];
  }
}
