import { expect, test } from "bun:test";
import { writeArchive } from "@prism3d/shared/archive";
import { readPlates } from "../plates";

const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const prusa = "http://schemas.slic3r.org/3mf/2017/06";
const path = "3D/Plate.model";
const omitted = { kind: "collapsed", path, object: 7, count: 1 } as const;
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
    expect(project.warnings).toEqual([omitted]);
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
  expect(project.warnings).toEqual([omitted]);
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

test("Bambu Studio and OrcaSlicer slots 1 through 32 stay distinct, including on child faces", async () => {
  const codes = [
    "4",
    "8",
    "0C",
    "1C",
    "2C",
    "3C",
    "4C",
    "5C",
    "6C",
    "7C",
    "8C",
    "9C",
    "AC",
    "BC",
    "CC",
    "DC",
    "EC",
    "0FC",
    "1FC",
    "2FC",
    "3FC",
    "4FC",
    "5FC",
    "6FC",
    "7FC",
    "8FC",
    "9FC",
    "AFC",
    "BFC",
    "CFC",
    "DFC",
    "EFC",
    "1FCEC1",
  ];
  const project = await paint(codes.map((code) => `paint_color="${code}"`));
  expect(project.warnings).toEqual([omitted]);
  const states: number[] = [];
  const splits: number[] = [];
  for (const layers of project.paint.values()) {
    for (const layer of layers)
      layer.visit({
        split(face) {
          splits.push(face);
        },
        leaf(_face, state) {
          states.push(state);
        },
      });
  }
  expect(splits).toEqual([32]);
  expect(states).toEqual([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31,
    32, 17, 19,
  ]);
});

test("a slot above 32 or repeated continuation digits cannot consume the next face", async () => {
  const project = await paint(['paint_color="0FFC"', `paint_color="${"F".repeat(100_000)}C"`, 'paint_color="EFC"']);
  expect(project.warnings).toEqual([{ kind: "paint", path, object: 7, attribute: "paint_color", count: 2 }, omitted]);
  expect([...project.paint.values()][0]?.[0]?.count).toBe(1);
});

test("an empty attribute leaves the face unpainted without losing adjacent paint", async () => {
  const project = await paint(['paint_color="" paint_seam=""', 'paint_color="8"']);
  expect(project.warnings).toEqual([omitted]);
  expect([...project.paint.values()][0]?.map((layer) => [layer.kind, layer.count])).toEqual([["filament", 1]]);
});

test("Prusa version 1 does not reinterpret unrecognised slots as Bambu continuations", async () => {
  const project = await paint(['slic3rpe:mmu_segmentation="EC"', 'slic3rpe:mmu_segmentation="0FC"']);
  expect(project.paint.size).toBe(0);
  expect(project.warnings).toEqual([
    { kind: "paint", path, object: 7, attribute: "slic3rpe:mmu_segmentation", count: 2 },
    omitted,
  ]);
});

test("a damaged paint tree never leaks a partial split; other faces still have their paint", async () => {
  const attributes = ["4", "1", "0GC", "84", "8D", "40", "8", "C", "FC", "G"].map((code) => `paint_color="${code}"`);
  const project = await paint(attributes);
  expect(project.warnings).toEqual([{ kind: "paint", path, object: 7, attribute: "paint_color", count: 8 }, omitted]);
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
    omitted,
  ]);
});

test("rebinding a prefix within a mesh keeps the valid supports separate from another vendor's markings", async () => {
  const project = await paint([
    'p:custom_supports="4"',
    'xmlns:p="urn:other" p:custom_supports="8"',
    'xmlns:p="urn:other" p:custom_supports="4"',
  ]);
  const states: number[][] = [];
  for (const layers of project.paint.values()) {
    for (const layer of layers)
      layer.visit({
        split() {
          throw new Error("Unexpected split");
        },
        leaf(face, state) {
          states.push([face, state]);
        },
      });
  }
  expect(states).toEqual([[0, 1]]);
  expect(project.warnings).toEqual([{ kind: "feature", path, feature: "triangle:p:custom_supports" }, omitted]);
});

test("a version metadata name uses the namespace bound at that element, not the prefix spelling", async () => {
  const project = await paint(
    ['p:mmu_segmentation="21EC"'],
    `<metadata xmlns:alternate="${prusa}" name="alternate:MmPaintingVersion">2</metadata>`,
  );
  expect(project.warnings).toEqual([omitted]);
  expect([...project.paint.values()][0]?.[0]?.count).toBe(1);
});

test("deeply nested paint is read without recursion or a retained tree for each face", async () => {
  const depth = 70_000;
  const code = "4".repeat(depth + 1) + "1".repeat(depth);
  const project = await paint([`paint_color="${code}"`]);
  expect(project.warnings).toEqual([omitted]);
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
