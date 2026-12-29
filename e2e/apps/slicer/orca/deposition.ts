import { expect } from "@playwright/test";
import { commandText, readBlock } from "../../../../apps/slicer/web/src/toolpath/block";
import { parseToolpath } from "../../../../apps/slicer/web/src/toolpath/parse";

function span(points: Float32Array, axis: number) {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (let i = axis; i < points.length; i += 3) {
    const value = points[i];
    if (value === undefined) throw new Error("Incomplete XYZ");
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return [min, max];
}

/** Independent of whether the two engines agree. A missing layer or misplaced
 * object in both outputs must still fail the proof. */
export function deposition(bytes: Buffer, left: number) {
  const result = parseToolpath(bytes, "server-orca-u1");
  if (result.status !== "toolpath") throw new Error(`Rejected U1 plan: ${result.status}`);
  const { lines, heights } = result.path;
  const wall = lines.find((line) => line.purpose === "outer");
  if (!wall) throw new Error("Missing outer wall");
  expect(heights).toHaveLength(15);
  for (const [index, height] of heights.entries()) {
    expect(height).toBeCloseTo(0.25 + 0.2 * index, 4);
    expect(wall.ends[index]).toBeGreaterThan(wall.ends[index - 1] ?? 0);
  }
  const x = span(wall.points, 0);
  const y = span(wall.points, 1);
  // 0.42 mm outer width puts the deposited centreline 0.21 mm inside the box.
  expect(x[0]).toBeCloseTo(left + 0.21, 1);
  expect(x[1]).toBeCloseTo(left + 9.79, 1);
  expect(y[0]).toBeCloseTo(27.21, 1);
  expect(y[1]).toBeCloseTo(34.79, 1);
  const roles = lines.map(({ purpose, points, ends }) => ({
    purpose,
    segments: points.length / 6,
    layers: Array.from(ends),
  }));
  return {
    x,
    y,
    layers: heights.length,
    roles,
  };
}

function checkLayer(layer: string, index: number) {
  const records = layer.split("\n");
  const commands = records.map((line) => commandText(line.trim())).filter(Boolean);
  // Later ;HEIGHT records describe a feature (e.g. internal bridging), not another layer.
  expect(records.find((line) => line.startsWith(";HEIGHT:"))).toBe(`;HEIGHT:${index ? "0.2" : "0.25"}`);
  expect(commands.filter((line) => line === "G92 E0")).toHaveLength(1);
  expect(commands).toContain(`SET_PRINT_STATS_INFO TOTAL_LAYER=15 CURRENT_LAYER=${index + 1}`);
  expect(records).not.toContain(";TYPE:Prime tower");
}

export function motion(text: string) {
  const layers = text.split("\n;LAYER_CHANGE\n").slice(1);
  if (layers.length !== 15) throw new Error("Expected 15 U1 layers");
  layers.forEach(checkLayer);
  let feed = 0;
  return layers.map((layer) => {
    const moves = [];
    for (const line of layer.split("\n")) {
      const command = commandText(line.trim());
      if (!command.startsWith("G1 ")) continue;
      const block = readBlock(command);
      if (typeof block === "string") throw new Error(`Invalid movement: ${command}`);
      const { words } = block;
      feed = words.get("F") ?? feed;
      if (feed <= 0) throw new Error("Missing feed rate");
      moves.push({
        xyz: [words.get("X"), words.get("Y"), words.get("Z")],
        feed,
        extrusion: words.get("E") ?? 0,
      });
    }
    expect(moves.length).toBeGreaterThan(0);
    return moves;
  });
}
