import { expect, test } from "bun:test";
import { readStl } from "@prism3d/shared/stl";
import type { Body, Engine } from "../../engine/engine";
import { writeExport } from "../write";
import { box } from "./fixtures";

const closed: Body = { handle: 1 };
const torn: Body = { handle: 2 };
const whole = box([10, 10, 10]);
/** Only what a file is written from. */
const engine = {
  mesh: (body: Body) => (body === torn ? { points: whole.points, triangles: whole.triangles.slice(3) } : whole),
  step: () => "ISO-10303-21;",
} as Pick<Engine, "mesh" | "step"> as Engine;
const shown = new Map([
  ["s_a/1", closed],
  ["s_b/1", torn],
]);
const chosen = [
  { id: "s_a/1", name: "Case" },
  { id: "s_b/1", name: "Lid" },
];

test("a body whose mesh does not close is named, and the file still holds it", async () => {
  const exported = await writeExport(engine, shown, chosen, { format: "stl", unit: "mm", detail: "fine" }, "Box");
  expect(exported?.open).toEqual(["s_b/1"]);
  const read = readStl(new Uint8Array((await exported?.file.arrayBuffer()) ?? new ArrayBuffer(0)), 100);
  expect(read.status === "ready" && read.points.length / 9).toBe(23);
});

test("a STEP file is never a mesh, so nothing in it is open", async () => {
  const exported = await writeExport(engine, shown, chosen, { format: "step" }, "Box");
  expect(exported?.open).toEqual([]);
  expect(await exported?.file.text()).toBe("ISO-10303-21;");
});
