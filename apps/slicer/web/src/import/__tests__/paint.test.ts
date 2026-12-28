import { expect, test } from "bun:test";
import { writeArchive } from "@prism3d/shared/archive";
import { readPlates } from "../plates";

const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const prusa = "http://schemas.slic3r.org/3mf/2017/06";
const path = "3D/Plate.model";
const types = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>`;
const links = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="build" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/${path}"/>
</Relationships>`;

async function paint(attributes: string[], metadata = "") {
  const faces = attributes.map((attr) => `<triangle v1="0" v2="1" v3="2" ${attr}/>`).join("");
  const model = `<model xmlns="${core}" xmlns:slic3rpe="${prusa}" xmlns:p="${prusa}">
    ${metadata}<resources><object id="7"><mesh><vertices>
      <vertex x="0" y="0" z="0"/><vertex x="1" y="0" z="0"/><vertex x="0" y="1" z="0"/>
    </vertices><triangles><triangle v1="1" v2="1" v3="2" paint_color="8"/>${faces}</triangles></mesh></object></resources>
    <build><item objectid="7"/><item objectid="7" transform="1 0 0 0 1 0 0 0 1 50 0 0"/></build></model>`;
  const files = { "[Content_Types].xml": types, "_rels/.rels": links, [path]: model };
  const bytes = new Map(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]));
  const result = await readPlates(await writeArchive(bytes));
  if (result.status !== "ready") throw new Error(result.status);
  return result;
}

test.each([
  ["paint_color", "paint_supports", "paint_seam", "paint_fuzzy_skin"],
  ["slic3rpe:mmu_segmentation", "slic3rpe:custom_supports", "slic3rpe:custom_seam", "p:fuzzy_skin"],
] as const)(
  "read %s and other paint once per mesh, using retained face numbers",
  async (color, supports, seam, fuzzy) => {
    const project = await paint([
      `${color}="4" ${supports}="8" ${fuzzy}="4"`,
      "",
      `${color}="0C" ${seam}="4"`,
      `${color}="DC" ${supports}="4" ${seam}="8"`,
    ]);
    expect(project.warnings).toEqual([]);
    expect(project.paint.size).toBe(1);
    const mesh = project.source.items[1]?.parts[0]?.mesh;
    if (!mesh) throw new Error("Missing copy");
    const states: unknown[] = [];
    for (const layer of project.paint.get(mesh) ?? []) {
      layer.visit({
        split() {
          throw new Error("Unexpected split");
        },
        leaf(face, state) {
          states.push([layer.kind, face, state]);
        },
      });
    }
    expect(states).toEqual([
      ["filament", 0, 1],
      ["filament", 2, 3],
      ["filament", 3, 16],
      ["supports", 0, 2],
      ["supports", 3, 1],
      ["fuzzy-skin", 0, 1],
      ["seam", 2, 1],
      ["seam", 3, 2],
    ]);
  },
);

test("split edges, nested branch order, unpainted areas and Prusa extended slots survive decoding", async () => {
  const project = await paint(
    ['slic3rpe:mmu_segmentation="048A"', 'slic3rpe:mmu_segmentation="480C4381"', 'slic3rpe:mmu_segmentation="21EC"'],
    '<metadata name="slic3rpe:MmPaintingVersion">2</metadata>',
  );
  expect(project.warnings).toEqual([]);
  const events: number[][] = [];
  for (const layers of project.paint.values()) {
    for (const layer of layers)
      layer.visit({
        split(face, sides, edge) {
          events.push([face, sides, edge]);
        },
        leaf(face, state) {
          events.push([face, state]);
        },
      });
  }
  expect(events).toEqual([
    [0, 2, 2],
    [0, 2],
    [0, 1],
    [0, 0],
    [1, 1, 0],
    [1, 2],
    [1, 3, 0],
    [1, 1],
    [1, 3],
    [1, 2],
    [1, 1],
    [2, 50],
  ]);
});

test("a damaged paint tree never leaks a partial split; other faces still have their paint", async () => {
  const attributes = ["4", "1", "0GC", "84", "8D", "40", "8", "C", "EC"].map((code) => `paint_color="${code}"`);
  const project = await paint(attributes);
  expect(project.warnings).toEqual([{ kind: "paint", path, object: 7, attribute: "paint_color", count: 7 }]);
  const faces: number[][] = [];
  for (const layers of project.paint.values()) {
    for (const layer of layers)
      layer.visit({
        split() {
          throw new Error("Invalid split was visited");
        },
        leaf(face, state) {
          faces.push([face, state]);
        },
      });
  }
  expect(faces).toEqual([
    [0, 1],
    [6, 2],
  ]);
});

test("unknown extensions, unknown paint versions and impossible support states are listed, not guessed", async () => {
  const project = await paint(
    ['paint_modifier="4" paint_supports="1C" slic3rpe:mmu_segmentation="4" xmlns:q="urn:other" q:custom_seam="4"'],
    '<metadata name="slic3rpe:MmPaintingVersion">3</metadata>',
  );
  expect(project.paint.size).toBe(0);
  expect(project.warnings).toEqual([
    { kind: "paint", path, object: 7, attribute: "paint_supports", count: 1 },
    { kind: "paint", path, object: 7, attribute: "slic3rpe:mmu_segmentation", count: 1 },
    { kind: "feature", path, feature: "triangle:paint_modifier" },
    { kind: "feature", path, feature: "triangle:q:custom_seam" },
  ]);
});

test("a prefix rebound within the same mesh cannot reinterpret another vendor's markings as supports", async () => {
  const project = await paint([
    'p:custom_supports="4"',
    'xmlns:p="urn:other" p:custom_supports="8"',
    'xmlns:p="urn:other" p:custom_supports="4"',
  ]);
  expect(project.paint.size).toBe(0);
  expect(project.warnings).toEqual([{ kind: "feature", path, feature: "triangle:p:custom_supports" }]);
});

test("deeply nested paint is read without recursion or a retained tree for each face", async () => {
  const depth = 70_000;
  const code = "4".repeat(depth + 1) + "1".repeat(depth);
  const project = await paint([`paint_color="${code}"`]);
  expect(project.warnings).toEqual([]);
  let splits = 0;
  let leaves = 0;
  for (const layers of project.paint.values()) {
    for (const layer of layers)
      layer.visit({
        split() {
          splits++;
        },
        leaf() {
          leaves++;
        },
      });
  }
  expect([splits, leaves]).toEqual([70_000, 70_001]);
});
