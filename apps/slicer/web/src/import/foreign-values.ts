import type { Setting, Settings } from "./settings";

// Only process fields with scalar representations may leave the worker, even for unsupported meanings.
// Never pass through arbitrary keys: profiles can contain host credentials, scripts and file locations.
const processKeys = new Set([
  "wall_loops",
  "perimeters",
  "outer_wall_line_width",
  "external_perimeter_extrusion_width",
  "scarf_joint_seam",
  "seam_position",
  "sparse_infill_density",
  "fill_density",
  "layer_height",
  "first_layer_height",
  "initial_layer_print_height",
  "top_shell_layers",
  "bottom_shell_layers",
  "top_solid_layers",
  "bottom_solid_layers",
  "sparse_infill_pattern",
  "fill_pattern",
  "ironing",
  "ironing_type",
  "brim_width",
  "enable_support",
  "support_material",
  "support_speed",
  "travel_speed",
  "outer_wall_speed",
  "external_perimeter_speed",
  "infill_speed",
  "sparse_infill_speed",
]);

export function processKey(key: string) {
  return processKeys.has(key);
}

const quantity = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?: ?mm|%)?$/;
// No free text or arbitrary identifiers (even a single word can be a printer macro).
const choices = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "none",
  "disabled",
  "enabled",
  "auto",
  "all",
  "everywhere",
  "contour",
  "contour_and_hole",
  "aligned",
  "aligned_back",
  "nearest",
  "rear",
  "back",
  "random",
  "grid",
  "rectilinear",
  "gyroid",
  "honeycomb",
  "cubic",
  "adaptivecubic",
  "triangles",
  "concentric",
  "monotonic",
  "top",
  "topmost",
  "solid",
]);

export function scalar(value: Setting | readonly Setting[]): value is Setting {
  if (typeof value === "string") return quantity.test(value) || choices.has(value.toLowerCase().replace(/[ -]/g, "_"));
  return typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

// Prefer no label to a filename, path or command-shaped identifier. IDs never depend on this text.
export function displayName(name: string | null | undefined) {
  if (!name || !/^[\p{L}\p{N} ()-]+$/u.test(name) || /\b[GMT]\d/i.test(name)) return {};
  return { name };
}

// Enough for a 16 x 16 source matrix. Bound text before splitting; never return just part of a matrix.
const MAX_CELLS = 256;
const MAX_CELL_LENGTH = 32;
const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function amount(cell: Setting) {
  const value = typeof cell === "string" && decimal.test(cell.trim()) ? Number(cell) : cell;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function numbers(cells: readonly Setting[]) {
  const values: number[] = [];
  for (const cell of cells) {
    if (typeof cell === "string" && cell.length > MAX_CELL_LENGTH) return "too-large";
    const value = amount(cell);
    if (value === undefined) return;
    values.push(value);
  }
  return values;
}

function sourceMatrix(settings: Settings) {
  const flush = settings.get("flush_volumes_matrix");
  const wiping = settings.get("wiping_volumes_matrix");
  if (flush !== undefined && wiping !== undefined) return;
  return flush ?? wiping;
}

export function purgeMatrix(settings: Settings) {
  const raw = sourceMatrix(settings);
  if (typeof raw === "string" && raw.length > MAX_CELL_LENGTH * MAX_CELLS) return "too-large";
  const cells = typeof raw === "string" ? raw.split(/[,;]/) : raw;
  if (!Array.isArray(cells) || !cells.length) return;
  if (cells.length > MAX_CELLS) return "too-large";
  if (!Number.isInteger(Math.sqrt(cells.length))) return;
  return numbers(cells);
}
