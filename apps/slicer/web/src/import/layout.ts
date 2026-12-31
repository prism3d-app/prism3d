import type { BuildItem, PlacedPart } from "@prism3d/shared/three-mf";
import type { Assignment } from "./assignments";
import type { Bed, Point } from "./settings";

export interface Plate extends Assignment {
  /** Scene offset in mm. Subtract it to draw the plate; never rewrite the source matrix. */
  readonly origin: Point | null;
  readonly outside: readonly number[];
}

// Bambu/Orca projects place beds in a shared coordinate system. A cell includes a 20% gap.
const CELL_SIZE = 1.2;
const FIRST: Point = [0, 0];
// Allow for the float32 surface representation at an edge, not a visually appreciable overhang.
const EDGE_MM = 0.001;

function bounds(bed: Bed) {
  const xs = bed.map(([x]) => x);
  const ys = bed.map(([, y]) => y);
  const left = Math.min(...xs);
  const bottom = Math.min(...ys);
  const right = Math.max(...xs);
  const top = Math.max(...ys);
  return { left, right, bottom, top, width: right - left, height: top - bottom };
}

type Bounds = ReturnType<typeof bounds>;

function fits(part: PlacedPart, bed: Bounds, [x, y]: Point) {
  const { lower, upper } = part.bounds;
  return (
    (lower[0] ?? 0) >= bed.left + x - EDGE_MM &&
    (lower[1] ?? 0) >= bed.bottom + y - EDGE_MM &&
    (upper[0] ?? 0) <= bed.right + x + EDGE_MM &&
    (upper[1] ?? 0) <= bed.top + y + EDGE_MM
  );
}

function outside(items: readonly BuildItem[], bed: Bounds, origin: Point) {
  return items.filter((item) => item.parts.some((part) => !fits(part, bed, origin))).map((item) => item.index);
}

function overlaps(item: BuildItem, bed: Bounds, [x, y]: Point) {
  return item.parts.some(
    ({ bounds: { lower, upper } }) =>
      (upper[0] ?? 0) >= bed.left + x &&
      (upper[1] ?? 0) >= bed.bottom + y &&
      (lower[0] ?? 0) <= bed.right + x &&
      (lower[1] ?? 0) <= bed.top + y,
  );
}

function locate(plate: Assignment, index: number, columns: number, bed: Bounds | null): Plate {
  // Sorted, unique, positive plate numbers can never catch up again after a gap.
  if (plate.number !== index + 1) return { ...plate, origin: null, outside: [] };
  if (!bed) return { ...plate, origin: index === 0 ? FIRST : null, outside: [] };
  const row = Math.floor(index / columns);
  const offset: Point = [(index % columns) * bed.width * CELL_SIZE, row ? -row * bed.height * CELL_SIZE : 0];
  const off = outside(plate.items, bed, offset);
  // An overhang isn't enough to disprove the grid. A later plate with every part entirely elsewhere is.
  const mismatch = index > 0 && off.length > 0 && !plate.items.some((item) => overlaps(item, bed, offset));
  return { ...plate, origin: mismatch ? null : offset, outside: off };
}

export function singlePlate(items: readonly BuildItem[], bed: Bed | null, number = 1): Plate {
  const off = bed ? outside(items, bounds(bed), FIRST) : [];
  return { number, name: null, items, settings: new Map(), origin: off.length ? null : FIRST, outside: off };
}

/** Saved editor plates already use plate-local coordinates, including parts outside the bed. */
export function editorPlate(plate: Assignment, bed: Bed | null): Plate {
  return { ...plate, origin: FIRST, outside: bed ? outside(plate.items, bounds(bed), FIRST) : [] };
}

export function locatePlates(plates: readonly Assignment[], shape: Bed | null) {
  const bed = shape && bounds(shape);
  const columns = Math.ceil(Math.sqrt(plates.length));
  return plates.map((plate, index) => locate(plate, index, columns, bed));
}

// PrusaSlicer 2.9 allows nine beds. A new square adds its right column, then its top row.
const GRID: readonly Point[] = [
  [0, 0],
  [1, 0],
  [0, 1],
  [1, 1],
  [2, 0],
  [2, 1],
  [0, 2],
  [1, 2],
  [2, 2],
];
const MAX_GAP_MM = 100;
const DIAGONAL_GAP = 0.3;

function prusaOrigins(bed: Bounds, row: boolean): Point[] {
  const gap = Math.min(MAX_GAP_MM, DIAGONAL_GAP * Math.hypot(bed.width, bed.height));
  return GRID.map(([x, y], index) =>
    row ? [index * bed.width * CELL_SIZE, 0] : [x * (bed.width + gap), y * (bed.height + gap)],
  );
}

function group(items: readonly BuildItem[], bed: Bounds, row: boolean): Plate[] | "ambiguous" | null {
  const plates = prusaOrigins(bed, row).map((origin, i) => {
    const members: BuildItem[] = [];
    return { number: i + 1, name: null, items: members, settings: new Map<string, string>(), origin, outside: [] };
  });
  let count = 0;
  let ambiguous = false;
  for (const item of items) {
    const matches = plates.filter(({ origin }) => overlaps(item, bed, origin));
    const [match] = matches;
    if (!match) return null;
    // A later item can still rule out this entire grid, so finish checking all items.
    if (matches.length > 1) ambiguous = true;
    match.items.push(item);
    count = Math.max(count, match.number);
  }
  if (ambiguous) return "ambiguous";
  return plates.slice(0, count).map((plate) => ({
    ...plate,
    outside: outside(plate.items, bed, plate.origin),
  }));
}

function usesRow(application: string | null) {
  const version = /PrusaSlicer[-\s]+(\d+)\.(\d+)/i.exec(application ?? "");
  if (!version) return null;
  const major = Number(version[1]);
  const minor = Number(version[2]);
  return major < 2 || (major === 2 && minor < 9);
}

export function prusaPlates(items: readonly BuildItem[], shape: Bed, application: string | null): Plate[] | null {
  const bed = bounds(shape);
  const knownRow = usesRow(application);
  const square = knownRow === true ? null : group(items, bed, false);
  const row = knownRow === false ? null : group(items, bed, true);
  if (square === "ambiguous" || row === "ambiguous") return null;
  // Both grids agree on the first bed, including objects that cross its outer edges.
  if (square && row && square.length > 1) return null;
  return square ?? row;
}
