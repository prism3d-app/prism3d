import { expect, test } from "bun:test";
import { writeArchive } from "@prism3d/shared/archive";
import { readPlates } from "../plates";

const types = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>`;
const links = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="build" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/build.model"/>
</Relationships>`;
const core = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02";
const first = `<triangle v1="0" v2="1" v3="2"/>`;
const collapsed = `<triangle v1="0" v2="0" v3="1"/>`;
const second = `<triangle v1="2" v2="1" v3="3"/>`;
const mesh = (id: number, faces: string) => `<object id="${id}"><mesh><vertices>
  <vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/>
  <vertex x="0" y="2" z="0"/><vertex x="2" y="2" z="0"/>
</vertices><triangles>${faces}</triangles></mesh></object>`;
const assembled = `${mesh(1, first)}${mesh(2, first + second)}
  <object id="3" name="Assembly"><components>
    <component objectid="2" transform="1 0 0 0 1 0 0 0 1 3 4 5"/>
    <component objectid="1"/>
  </components></object>`;
const volumes = mesh(3, first + collapsed + second);
const omitted = { kind: "collapsed", path: "3D/build.model", object: 3, count: 1 } as const;
const bam = "Metadata/model_settings.config";
const prusa = "Metadata/Slic3r_PE_model.config";
const plate = (number: number, copy: number) => `<plate>
  <metadata key="plater_id" value="${number}"/>
  <model_instance><metadata key="object_id" value="3"/><metadata key="instance_id" value="${copy}"/></model_instance>
</plate>`;
const part = (id: number, subtype: string, fields = "") => `<part id="${id}" subtype="${subtype}">${fields}</part>`;
const component = (id: number, x: number, path = "") =>
  `<component objectid="${id}" ${path && `p:path="${path}"`} transform="1 0 0 0 1 0 0 0 1 ${x} 0 0"/>`;
const assembly = (children: string) => `<object id="3"><components>${children}</components></object>`;
const external = {
  "3D/other.model": `<model xmlns="${core}"><resources>${mesh(1, second)}</resources></model>`,
  "3D/_rels/build.model.rels": links.replace("/3D/build.model", "/3D/other.model"),
};
const range = (first: number, last: number, kind: string) =>
  `<volume firstid="${first}" lastid="${last}">
     <metadata type="volume" key="name" value="Faces ${first}"/>
     <metadata type="volume" key="volume_type" value="${kind}"/>
   </volume>`;

async function read(resources: string, config: string, path: string, extra: Record<string, string> = {}) {
  const model = `<model xmlns="${core}" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"><resources>${resources}</resources>
    <build><item objectid="3"/><item objectid="3" transform="1 0 0 0 1 0 0 0 1 20 0 0"/></build>
  </model>`;
  const files = {
    "[Content_Types].xml": types,
    "_rels/.rels": links,
    "3D/build.model": model,
    [path]: `<config>${config}</config>`,
    ...extra,
  };
  const bytes = new Map(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]));
  return readPlates(await writeArchive(bytes));
}

async function project(resources: string, config: string, path = bam, extra?: Record<string, string>) {
  const result = await read(resources, config, path, extra);
  if (result.status !== "ready") throw new Error(result.status);
  return result;
}

test("reordered unique IDs match by ID, keeping object and volume overrides separate", async () => {
  const settings = `<object id="3"><metadata key="name" value="Bracket"/>
    <metadata key="extruder" value="1"/>
    <metadata face_count="3"/>
    ${part(1, "modifier_part", '<metadata key="name" value="Reinforcement"/><metadata key="extruder" value="2"/>')}
    ${part(2, "normal_part", '<metadata key="sparse_infill_density" value="35%"/>')}
  </object>`;
  const result = await project(assembled, settings);
  expect(result.warnings).toEqual([]);
  expect(result.objects.size).toBe(1);
  const object = result.objects.get(3);
  expect(object?.name).toBe("Bracket");
  expect(object?.settings.get("extruder")).toBe("1");
  const [body, modifier] = object?.volumes ?? [];
  expect(body).toMatchObject({ part: 0, first: 0, count: 2, role: "model" });
  expect(body?.settings.get("sparse_infill_density")).toBe("35%");
  expect(modifier).toMatchObject({ part: 1, first: 0, count: 1, name: "Reinforcement", role: "modifier" });
  expect(modifier?.settings.get("extruder")).toBe("2");
  expect(result.plates[0]?.items.map((item) => item.parts[0]?.matrix.slice(9))).toEqual([
    [3, 4, 5],
    [23, 4, 5],
  ]);
});

test("an invalid plate assignment does not erase a valid negative volume", async () => {
  const result = await project(assembled, `<object id="3">${part(1, "negative_part")}</object>${plate(1, 99)}`);
  expect(result.warnings).toEqual([{ kind: "settings", path: bam, key: null }]);
  expect(result.objects.get(3)?.volumes[1]?.role).toBe("negative");
});

test("ambiguous object settings do not discard the plate assignments", async () => {
  for (const object of [
    `<object id="3">${part(1, "normal_part")}${part(1, "negative_part")}</object>`,
    `<object id="3"/><object id="3"><metadata key="extruder" value="2"/>${part(2, "modifier_part")}</object>`,
    `<object id="3">${part(1, "normal_part", '<metadata key="name" value="a"/><metadata key="name" value="b"/>')}</object>`,
  ]) {
    const result = await project(assembled, `${plate(1, 1)}${object}${plate(2, 0)}`);
    expect(result.plates.map((p) => p.items.map((item) => item.index))).toEqual([[1], [0]]);
    expect(result.objects.get(3)?.volumes.map((v) => v.role)).toEqual(["unsupported", "unsupported"]);
    expect(result.objects.get(3)?.settings.size).toBe(0);
    expect(result.warnings).toEqual([
      { kind: "modifier", object: 3 },
      { kind: "layout", plates: [2] },
    ]);
  }
});

test.each([
  ["negative_part", "negative"],
  ["support_blocker", "blocker"],
  ["support_enforcer", "enforcer"],
] as const)("a %s is not an additional printed body", async (kind, expected) => {
  const result = await project(assembled, `<object id="3">${part(1, kind)}</object>`);
  const object = result.objects.get(3);
  expect(object?.name).toBe("Assembly");
  expect(object?.volumes.map((volume) => volume.role)).toEqual(["model", expected]);
  expect(result.warnings).toEqual([]);
});

test.each([
  ["NegativeVolume", "negative"],
  ["ParameterModifier", "modifier"],
  ["SupportBlocker", "blocker"],
  ["SupportEnforcer", "enforcer"],
] as const)("a Prusa %s retains the correct faces after dropping a collapsed facet", async (kind, expected) => {
  const settings = `<object id="3">${range(2, 2, kind)}${range(0, 1, "ModelPart")}</object>`;
  const result = await project(volumes, settings, prusa);
  const [body, modifier] = result.objects.get(3)?.volumes ?? [];
  expect(body).toMatchObject({ role: "model", first: 0, count: 1, name: "Faces 0" });
  expect(modifier).toMatchObject({ role: expected, first: 1, count: 1, name: "Faces 2" });
  expect(result.warnings).toEqual([omitted]);
});

test("the modifier flag in a Prusa volume is distinct from a regular part", async () => {
  const settings = `<object id="3"><volume firstid="0" lastid="2">
    <metadata type="volume" key="modifier" value="1"/></volume></object>`;
  const result = await project(volumes, settings, prusa);
  expect(result.objects.get(3)?.volumes[0]).toMatchObject({ role: "modifier", count: 2 });
});

test("face boundaries in a later Prusa volume count only retained faces from previous volumes", async () => {
  const model = mesh(3, collapsed + first + second + collapsed + collapsed + first + second);
  const settings = `<object id="3">${range(0, 1, "ModelPart")}${range(2, 5, "NegativeVolume")}${range(6, 6, "SupportBlocker")}</object>`;
  const result = await project(model, settings, prusa);
  expect(result.source.items[0]?.parts[0]?.mesh.skippedFaces).toEqual(new Uint32Array([0, 3, 4]));
  expect(result.warnings).toEqual([{ ...omitted, count: 3 }]);
  expect(result.objects.get(3)?.volumes.map(({ first, count }) => [first, count])).toEqual([
    [0, 1],
    [1, 2],
    [3, 1],
  ]);
});

test("unknown modifier types stay visible and are never interpreted as positive geometry", async () => {
  const result = await project(assembled, `<object id="3">${part(2, "future_modifier")}</object>`);
  expect(result.objects.get(3)?.volumes.map((v) => v.role)).toEqual(["unsupported", "model"]);
  expect(result.warnings).toEqual([{ kind: "modifier", object: 3 }]);
});

test("OrcaSlicer Precise Seam helpers are reported rather than treated as ordinary modifiers", async () => {
  const seam = part(1, "modifier_part", '<metadata key="precise_seam_type" value="precise_seam_left"/>');
  const result = await project(assembled, `<object id="3">${part(2, "normal_part")}${seam}</object>`);
  const entries = result.objects.get(3)?.volumes;
  expect(entries?.map(({ role }) => role)).toEqual(["model", "unsupported"]);
  expect(entries?.[1]?.settings.get("precise_seam_type")).toBe("precise_seam_left");
  expect(result.warnings).toEqual([{ kind: "modifier", object: 3 }]);
});

test("a collapsed-only range leaves the roles and settings of its neighbours intact", async () => {
  const config = range(0, 0, "ModelPart") + range(1, 1, "NegativeVolume") + range(2, 2, "SupportEnforcer");
  const result = await project(volumes, `<object id="3">${config}</object>`, prusa);
  expect(result.warnings).toEqual([omitted]);
  expect(result.objects.get(3)?.volumes.map((v) => [v.role, v.name, v.first, v.count])).toEqual([
    ["model", "Faces 0", 0, 1],
    ["negative", "Faces 1", 1, 0],
    ["enforcer", "Faces 2", 1, 1],
  ]);
});

test("explicitly empty roles cannot become solids", async () => {
  for (const [file, record] of [
    [bam, part(3, "")],
    [prusa, range(0, 2, "")],
  ] as const) {
    const result = await project(volumes, `<object id="3">${record}</object>`, file);
    expect(result.objects.get(3)?.volumes[0]?.role).toBe("unsupported");
    expect(result.warnings).toEqual([{ kind: "modifier", object: 3 }, omitted]);
  }
});

test("a missing role still identifies an ordinary part", async () => {
  for (const [file, record] of [
    [bam, '<part id="3"/>'],
    [prusa, '<volume firstid="0" lastid="2"/>'],
  ] as const) {
    const result = await project(volumes, `<object id="3">${record}</object>`, file);
    expect(result.objects.get(3)?.volumes[0]).toMatchObject({ component: 0, part: 0, count: 2, role: "model" });
    expect(result.warnings).toEqual([omitted]);
  }
});

test("unusable volume boundaries never assign a cutter to the wrong faces", async () => {
  for (const invalid of [
    range(0, 1, "ModelPart"),
    range(0, 1, "ModelPart") + range(1, 2, "NegativeVolume"),
    range(0, 3, "ModelPart"),
    range(0, 2, "ModelPart") + part(3, "normal_part"),
    part(99, "negative_part"),
  ]) {
    const result = await project(volumes, `<object id="3">${invalid}</object>`, prusa);
    expect(result.objects.get(3)?.volumes[0]).toMatchObject({ role: "unsupported", count: 2 });
    expect(result.warnings).toEqual([{ kind: "modifier", object: 3 }, omitted]);
  }
});

test("objects that have no instance are reported instead of overwriting another object's settings", async () => {
  const result = await project(assembled, `<object id="55">${part(1, "modifier_part")}</object><object id="?"/>`);
  expect(result.objects.size).toBe(0);
  expect(result.warnings).toEqual([
    { kind: "modifier", object: 55 },
    { kind: "modifier", object: null },
  ]);
});

test("three screw holes share one cutter mesh but retain their own names and positions", async () => {
  const copies = [5, 10, 15].map((x) => component(1, x)).join("");
  const model = mesh(1, first) + mesh(2, second) + assembly(component(2, 0) + copies);
  const holes = ["Left", "Middle", "Right"].map((name) =>
    part(1, "negative_part", `<metadata key="name" value="${name}"/>`),
  );
  const result = await project(model, `<object id="3">${part(2, "normal_part")}${holes.join("")}</object>`);
  expect(result.warnings).toEqual([]);
  const item = result.source.items[0];
  expect(item?.parts[1]?.mesh).toBe(item?.parts[3]?.mesh);
  expect(result.objects.get(3)?.volumes.map((v) => [v.role, v.name, item?.parts[v.part]?.matrix[9]])).toEqual([
    ["model", null, 0],
    ["negative", "Left", 5],
    ["negative", "Middle", 10],
    ["negative", "Right", 15],
  ]);
});

test.each(["", "/3D/other.model"])(
  "a mesh shared by a solid and a modifier keeps separate settings (path %s)",
  async (path) => {
    const model = (path ? "" : mesh(1, first)) + assembly(component(1, 0, path) + component(1, 7, path));
    const modifier = part(1, "modifier_part", '<metadata key="wall_loops" value="6"/>');
    const result = await project(
      model,
      `<object id="3">${part(1, "normal_part")}${modifier}</object>`,
      bam,
      path ? external : {},
    );
    const [body, copy] = result.source.items[0]?.parts ?? [];
    expect(body?.mesh).toBe(copy?.mesh);
    expect(result.objects.get(3)?.volumes.map((v) => [v.role, v.settings.get("wall_loops")])).toEqual([
      ["model", undefined],
      ["modifier", "6"],
    ]);
    expect(result.warnings).toEqual([]);
  },
);

test("matching positions distinguish the same part number in two model documents", async () => {
  const model = mesh(1, first) + assembly(component(1, 0) + component(1, 3, "/3D/other.model"));
  const records = part(1, "normal_part") + part(1, "negative_part");
  const result = await project(model, `<object id="3">${records}</object>`, bam, external);
  expect(result.warnings).toEqual([]);
  expect(result.objects.get(3)?.volumes.map((v) => [v.part, v.role])).toEqual([
    [0, "model"],
    [1, "negative"],
  ]);
});

test("reordered or incomplete records cannot assign a modifier by a repeated ID alone", async () => {
  const model = mesh(1, first) + mesh(2, second) + assembly(component(1, 0) + component(2, 3) + component(1, 5));
  for (const records of [
    part(1, "normal_part") + part(1, "negative_part") + part(2, "normal_part"),
    part(1, "negative_part"),
  ]) {
    const result = await project(model, `<object id="3">${records}</object>`);
    expect(result.warnings).toEqual([{ kind: "modifier", object: 3 }]);
    expect(result.objects.get(3)?.volumes.map((v) => v.role)).toEqual(["unsupported", "unsupported", "unsupported"]);
  }
});

test("a negative assembly applies to both leaves even if one external leaf shares the assembly ID", async () => {
  const model =
    mesh(1, first) +
    `<object id="2"><components>
    ${component(1, 0)}${component(2, 7, "/3D/other.model")}
  </components></object>` +
    assembly(component(2, 2));
  const result = await project(model, `<object id="3">${part(2, "negative_part")}</object>`, bam, {
    ...external,
    "3D/other.model": `<model xmlns="${core}"><resources>${mesh(2, second)}</resources></model>`,
  });
  expect(result.objects.get(3)?.volumes.map((v) => [v.part, v.role])).toEqual([
    [0, "negative"],
    [1, "negative"],
  ]);
  expect(result.warnings).toEqual([]);
});

test("settings follow each direct assembly occurrence, not the mesh ID inside it", async () => {
  const model =
    mesh(1, first) +
    `<object id="4"><components>${component(1, 1)}</components></object>` +
    assembly(component(4, 2) + component(4, 12));
  const config = part(4, "normal_part") + part(4, "modifier_part", '<metadata key="extruder" value="2"/>');
  const result = await project(model, `<object id="3">${config}</object>`);
  expect(result.objects.get(3)?.volumes.map((v) => [v.component, v.role, v.settings.get("extruder")])).toEqual([
    [0, "model", undefined],
    [1, "modifier", "2"],
  ]);
  expect(result.warnings).toEqual([]);
});

test("a nested negative part keeps one editable component and one record per leaf at any depth", async () => {
  const cutter = `<object id="4"><components>${component(1, 0)}${component(2, 5)}</components></object>`;
  const group = `<object id="5"><components>${component(4, 1)}</components></object>`;
  for (const id of [4, 5]) {
    const model = mesh(1, first) + mesh(2, second) + cutter + group + assembly(component(1, 20) + component(id, 10));
    const config = part(
      id,
      "negative_part",
      '<metadata key="name" value="Bores"/><metadata key="extruder" value="2"/>',
    );
    const result = await project(model, `<object id="3">${config}</object>`);
    expect(result.warnings).toEqual([]);
    const spans = result.objects.get(3)?.volumes ?? [];
    expect(spans.map((v) => [v.component, v.part, v.role, v.name, v.settings.get("extruder")])).toEqual([
      [0, 0, "model", null, undefined],
      [1, 1, "negative", "Bores", "2"],
      [1, 2, "negative", "Bores", "2"],
    ]);
    expect(spans[1]?.settings).toBe(spans[2]?.settings);
  }
});

test("every leaf gets its parent's role regardless of leaf ID, sibling order or record order", async () => {
  const cutter = `<object id="4"><components>${component(1, 0)}${component(2, 5)}</components></object>`;
  for (const [left, right] of [
    [1, 4],
    [4, 1],
  ] as const) {
    const model = mesh(1, first) + mesh(2, second) + cutter + assembly(component(left, 0) + component(right, 7));
    for (const config of [
      part(4, "negative_part"),
      part(1, "support_blocker") + part(4, "negative_part"),
      part(4, "negative_part") + part(1, "support_blocker"),
    ]) {
      const result = await project(model, `<object id="3">${config}</object>`);
      const spans = result.objects.get(3)?.volumes ?? [];
      const children = left === 4 ? spans.slice(0, 2) : spans.slice(1);
      expect(children.map((v) => v.role)).toEqual(["negative", "negative"]);
      expect(result.warnings).toEqual([]);
    }
  }
});

test("build IDs shared between documents cannot silently acquire the same settings or plate assignments", async () => {
  const model = `<model xmlns="${core}" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06">
    <resources>${mesh(3, first)}</resources>
    <build><item objectid="3"/><item objectid="3" p:path="/3D/other.model"/></build></model>`;
  const config = `<object id="3">${part(3, "negative_part")}</object>${plate(1, 1)}${plate(2, 0)}`;
  const result = await project("", config, bam, {
    ...external,
    "3D/build.model": model,
    "3D/other.model": `<model xmlns="${core}"><resources>${mesh(3, first + second)}</resources></model>`,
  });
  expect(result.warnings).toEqual([
    { kind: "modifier", object: 3 },
    { kind: "settings", path: bam, key: null },
  ]);
  expect(result.plates.map((p) => p.items.map((i) => i.index))).toEqual([[0, 1]]);
  expect(result.objects.has(3)).toBe(false);
});

test("an excessive region list refuses the project instead of retaining a partial table", async () => {
  const config = `<object id="3">${'<volume firstid="0" lastid="0"/>'.repeat(40_000)}</object>`;
  expect(await read(volumes, config, prusa)).toEqual({ status: "too-large", at: prusa, limit: "metadata" });
});
