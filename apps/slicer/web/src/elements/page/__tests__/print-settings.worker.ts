import { isList, isRecord } from "@prism3d/shared/cad/shape";

// Test adapter only: the first layer of translated instances of one box.
// No infill, startup commands or machine support. Never send this to a printer.
function box(mesh: unknown) {
  if (!(mesh instanceof ArrayBuffer) || mesh.byteLength !== 12 * 36) throw new Error("Expected twelve triangles");
  const points = new DataView(mesh);
  const corners = new Set<string>();
  const xs = new Set<number>();
  const ys = new Set<number>();
  const zs = new Set<number>();
  for (let offset = 0; offset < points.byteLength; offset += 12) {
    const x = points.getFloat32(offset, true);
    const y = points.getFloat32(offset + 4, true);
    const z = points.getFloat32(offset + 8, true);
    xs.add(x);
    ys.add(y);
    zs.add(z);
    corners.add(`${x},${y},${z}`);
  }
  if (corners.size !== 8 || ![xs, ys, zs].every((axis) => axis.size === 2)) throw new Error("Expected a box");
  if (Math.min(...zs) !== 0 || Math.max(...zs) < 0.2) throw new Error("Missing first layer");
  return { left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys) };
}

function only(value: unknown) {
  if (!isList(value) || value.length !== 1) throw new Error("Expected one entry");
  return value[0];
}

function placement(object: unknown, handle: string) {
  if (!isRecord(object) || typeof object["id"] !== "string") throw new Error("Missing occurrence");
  const part = only(object["parts"]);
  if (!isRecord(part) || part["kind"] !== "solid" || part["mesh"] !== handle) throw new Error("Expected one solid");
  return { id: object["id"], ...translationOf(part["transform"]) };
}

function translationOf(matrix: unknown) {
  if (!isList(matrix)) throw new Error("Missing placement");
  const x = matrix[3];
  const y = matrix[7];
  if (typeof x !== "number" || typeof y !== "number") throw new Error("Missing translation");
  const translation = [1, 0, 0, x, 0, 1, 0, y, 0, 0, 1, 0];
  if (matrix.length !== translation.length || !translation.every((entry, i) => entry === matrix[i]))
    throw new Error("Expected an XY translation");
  return { x, y };
}

function placements(plate: unknown) {
  const mesh = isRecord(plate) && only(plate["meshes"]);
  const objects = isRecord(plate) && plate["objects"];
  if (!isRecord(mesh) || typeof mesh["handle"] !== "string") throw new Error("Missing mesh");
  const handle = mesh["handle"];
  if (!isList(objects) || !objects.length || objects.length > 2) throw new Error("Expected one or two boxes");
  return objects.map((object) => placement(object, handle));
}

function dimension(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && value >= min && value <= max;
}

function wallCount(count: unknown) {
  if (!dimension(count, 1, 6) || !Number.isInteger(count)) {
    throw new Error("Expected a bounded wall count");
  }
  return count;
}

function processSettings(settings: unknown, ids: readonly string[]) {
  const process = isRecord(settings) && settings["process"];
  const local = isRecord(settings) && settings["local"];
  if (!isRecord(process) || !isRecord(local)) throw new Error("Missing resolved process");
  const count = wallCount(process["walls"]);
  const outer = process["outer_wall_line_width"];
  if (!dimension(outer, 0, 1)) throw new Error("Expected a width in mm");
  return { count, outer, overrides: wallOverrides(local, ids) };
}

function wallOverrides(local: Readonly<Record<string, unknown>>, ids: readonly string[]) {
  const overrides = new Map<string, number>();
  for (const [id, values] of Object.entries(local)) {
    if (!ids.includes(id) || !isRecord(values) || Object.keys(values).length !== 1)
      throw new Error("Only occurrence wall overrides are supported");
    overrides.set(id, wallCount(values["walls"]));
  }
  return overrides;
}

function walls(bounds: ReturnType<typeof box>, count: number, outer: number) {
  const { left, right, bottom, top } = bounds;
  const nozzle = 0.4;
  const moves: string[] = [];
  let inset = 0;
  for (let i = 0; i < count; i++) {
    const width = i === 0 && outer !== 0 ? outer : nozzle;
    const offset = inset + width / 2;
    inset += width;
    if (2 * inset > Math.min(right - left, top - bottom)) throw new Error("Walls do not fit");
    const x = (left + offset).toFixed(3);
    const y = (bottom + offset).toFixed(3);
    const endX = (right - offset).toFixed(3);
    const endY = (top - offset).toFixed(3);
    moves.push(
      `G0 X${x} Y${y}`,
      i === 0 ? ";TYPE:Outer wall" : ";TYPE:Inner wall",
      `G1 X${endX} E1`,
      `G1 Y${endY} E1`,
      `G1 X${x} E1`,
      `G1 Y${y} E1`,
    );
  }
  return moves;
}

function firstLayer(mesh: unknown, plate: unknown, settings: unknown) {
  const { left, right, bottom, top } = box(mesh);
  const boxes = placements(plate);
  const { count, outer, overrides } = processSettings(
    settings,
    boxes.map(({ id }) => id),
  );
  const moves = ["G90", "M83", "G0 Z0.2"];
  for (const { id, x, y } of boxes) {
    const bounds = { left: left + x, right: right + x, bottom: bottom + y, top: top + y };
    moves.push(...walls(bounds, overrides.get(id) ?? count, outer));
  }
  return new TextEncoder().encode(`${moves.join("\n")}\n`);
}

self.addEventListener("message", async ({ data }: MessageEvent<unknown>) => {
  if (!isRecord(data) || typeof data["control"] !== "string") throw new Error("Missing SDK request");
  const request: unknown = JSON.parse(data["control"]);
  if (!isRecord(request) || request["protocol"] !== 1 || request["op"] !== "slice") throw new Error("Expected slice");
  const output = firstLayer(only(data["meshes"]), request["plate"], request["settings"]);
  const limit = request["maxOutputBytes"];
  if (typeof limit !== "number" || output.byteLength > limit) throw new Error("Output exceeds budget");
  const digest = await crypto.subtle.digest("SHA-256", output);
  const sha256 = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const control = JSON.stringify({
    protocol: 1,
    id: request["id"],
    op: "complete",
    result: { recipe: request["recipe"], output: { bytes: output.byteLength, sha256 } },
    estimates: { grams: null, seconds: null },
  });
  self.postMessage({ control, output: output.buffer }, { transfer: [output.buffer] });
});
