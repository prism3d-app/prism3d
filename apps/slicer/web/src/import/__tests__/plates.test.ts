import { expect, test } from "bun:test";
import { writeArchive } from "@prism3d/shared/archive";
import { readPlates } from "../plates";

const types = `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>
</Types>`;
const links = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="root" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" Target="/3D/main.model"/>
</Relationships>`;
const object = (id: number) => `<object id="${id}" name="Part ${id}"><mesh>
  <vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices>
  <triangles><triangle v1="0" v2="1" v3="2"/></triangles>
</mesh></object>`;
const item = (id: number, x: number, y: number) => `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 0"/>`;
const instance = (id: number, copy: number) =>
  `<model_instance><metadata key="object_id" value="${id}"/><metadata key="instance_id" value="${copy}"/></model_instance>`;
const plate = (number: number, items: string) =>
  `<plate><metadata key="plater_id" value="${number}"/><metadata key="plater_name" value="Kit ${number}"/>
  <metadata key="locked" value="true"/>${items}</plate>`;
const modelSettings = "Metadata/model_settings.config";
const projectSettings = "Metadata/project_settings.config";
const prusaSettings = "Metadata/Slic3r_PE.config";
const bed = ["0x0", "200x0", "200x100", "0x100"];
const profile = JSON.stringify({ printable_area: bed, nozzle_diameter: ["0.4"], layer_height: "0.16" });

async function read(
  items: string,
  parts: Record<string, string> = {},
  application = "BambuStudio-02.06.00.51",
  extra = "",
) {
  const app = application && `<metadata name="Application">${application}</metadata>`;
  const model = `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">${app}
    <resources>${object(1)}${object(2)}${extra}</resources><build>${items}</build></model>`;
  const files = { "[Content_Types].xml": types, "_rels/.rels": links, "3D/main.model": model, ...parts };
  const bytes = new Map(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text)]));
  return readPlates(await writeArchive(bytes));
}

async function opened(...args: Parameters<typeof read>) {
  const project = await read(...args);
  if (project.status !== "ready") throw new Error(project.status);
  return project;
}

test.each(["BambuStudio-02.06.00.51", "OrcaSlicer-2.3.1"])(
  "%s uses object and copy together, even with other items between copies and reversed plate records",
  async (application) => {
    const records = plate(2, instance(1, 1)) + plate(1, instance(1, 0) + instance(2, 0));
    const project = await opened(
      item(1, 1, 5) + item(2, 51, 15) + item(1, 270, 35),
      {
        [modelSettings]: `<config><object id="1"><metadata key="name" value="Not a plate"/></object>${records}</config>`,
        [projectSettings]: profile,
      },
      application,
    );
    expect(project.application).toBe(application);
    expect(project.bed).toEqual([
      [0, 0],
      [200, 0],
      [200, 100],
      [0, 100],
    ]);
    expect(project.settings.get("nozzle_diameter")).toEqual(["0.4"]);
    expect(project.settings.get("layer_height")).toBe("0.16");
    expect(project.plates.map((p) => p.name)).toEqual(["Kit 1", "Kit 2"]);
    expect(project.plates.map((p) => p.origin)).toEqual([
      [0, 0],
      [240, 0],
    ]);
    expect(project.plates.map((p) => p.items.map((entry) => entry.index))).toEqual([[0, 1], [2]]);
    expect(project.plates[1]?.items[0]?.parts[0]?.matrix.slice(9)).toEqual([270, 35, 0]);
    expect(project.plates[1]?.settings.get("locked")).toBe("true");
    expect(project.warnings).toEqual([]);
  },
);

test.each([
  {
    count: 2,
    origins: [
      [0, 0],
      [240, 0],
    ],
  },
  {
    count: 3,
    origins: [
      [0, 0],
      [240, 0],
      [0, -120],
    ],
  },
  {
    count: 5,
    origins: [
      [0, 0],
      [240, 0],
      [480, 0],
      [0, -120],
      [240, -120],
    ],
  },
])("$count plates retain the authored grid even when only the first is occupied", async ({ count, origins }) => {
  const list = Array.from({ length: count }, (_, i) => plate(i + 1, i ? "" : instance(1, 0))).join("");
  const project = await opened(item(1, 1, 5), {
    [modelSettings]: `<config>${list}</config>`,
    [projectSettings]: profile,
  });
  expect(project.plates.map((p) => p.origin)).toEqual([...origins]);
  expect(project.warnings).toEqual([]);
  expect(project.isSlicerProject).toBe(true);
});

test("missing plate numbers leave only the plates after the gap unresolved, without moving any copies", async () => {
  const numbers = [1, 2, 4, 5];
  const list = numbers.map((number, i) => plate(number, instance(1, i))).join("");
  const items = item(1, 10, 10) + item(1, 250, 10) + item(1, 10, -115) + item(1, 250, -115);
  const project = await opened(items, {
    [modelSettings]: `<config>${list}</config>`,
    [projectSettings]: profile,
  });
  expect(project.plates.map((p) => p.number)).toEqual(numbers);
  expect(project.plates.map((p) => p.origin)).toEqual([[0, 0], [240, 0], null, null]);
  expect(project.plates.map((p) => p.items[0]?.index)).toEqual([0, 1, 2, 3]);
  expect(project.warnings).toEqual([{ kind: "layout", plates: [4, 5] }]);
});

test("a round bed still supplies the grid stride through its bounding box", async () => {
  const list = plate(1, instance(1, 0)) + plate(2, instance(1, 1));
  const circle = ["0x100", "60x80", "100x0", "60x-80", "0x-100", "-60x-80", "-100x0", "-60x80"];
  const project = await opened(item(1, 1, 5) + item(1, 230, 20), {
    [modelSettings]: `<config>${list}</config>`,
    [projectSettings]: JSON.stringify({ printable_area: circle }),
  });
  expect(project.plates.map((p) => p.origin)).toEqual([
    [0, 0],
    [240, 0],
  ]);
  expect(project.warnings).toEqual([]);
});

test("overhangs are outside, not evidence that the explicit plate layout is wrong", async () => {
  const list = plate(1, instance(1, 0)) + plate(2, instance(1, 1) + instance(2, 0));
  const project = await opened(item(1, 198, 0) + item(1, 248, 10) + item(2, 455, 10), {
    [modelSettings]: `<config>${list}</config>`,
    [projectSettings]: profile,
  });
  expect(project.plates.map((p) => p.origin)).toEqual([
    [0, 0],
    [240, 0],
  ]);
  expect(project.plates.map((p) => p.outside)).toEqual([[0], [2]]);
  expect(project.warnings).toEqual([]);
});

test("a row-spacing mismatch keeps the whole plate together and flags the object outside its bed", async () => {
  const list = [1, 2, 3, 4].map((n) => plate(n, instance(1, n - 1) + (n === 3 ? instance(2, 0) : ""))).join("");
  const project = await opened(
    item(1, 2, 1) + item(1, 250, 6) + item(1, 15, -145) + item(1, 250, -115) + item(2, 20, -135),
    { [modelSettings]: `<config>${list}</config>`, [projectSettings]: profile },
    "OrcaSlicer-1.9.0",
  );
  expect(project.plates.map((p) => p.origin)).toEqual([[0, 0], [240, 0], null, [240, -120]]);
  const third = project.plates[2];
  expect(third?.items.map((i) => i.matrix.slice(9))).toEqual([
    [15, -145, 0],
    [20, -135, 0],
  ]);
  expect(third?.outside).toEqual([2, 4]);
  expect(project.warnings).toEqual([{ kind: "layout", plates: [3] }]);
});

test("without reliable grid dimensions explicit membership still wins; unused copies are never hidden", async () => {
  const list = plate(1, instance(1, 0)) + plate(2, instance(2, 0));
  const result = await opened(item(1, 0, 0) + item(1, 15, 0) + item(2, 311, 1), {
    [modelSettings]: `<config>${list}</config>`,
  });
  expect(result.plates.map((p) => p.items.map((entry) => entry.index))).toEqual([[0], [2], [1]]);
  expect(result.warnings).toEqual([{ kind: "layout", plates: [2, 3] }]);
});

test("a plain model keeps its coordinates on one ordinary plate without a guessed printer", async () => {
  const project = await opened(item(1, -720, 811) + item(2, -687, 855), {}, "");
  expect(project.application).toBeNull();
  expect(project.isSlicerProject).toBe(false);
  expect(project.bed).toBeNull();
  expect(project.settings.size).toBe(0);
  expect(project.plates).toHaveLength(1);
  expect(project.plates[0]?.items.map((i) => i.matrix.slice(9))).toEqual([
    [-720, 811, 0],
    [-687, 855, 0],
  ]);
  expect(project.warnings).toEqual([]);
});

test("PrusaSlicer 2.9 infers four beds in a growing square independently of build order", async () => {
  // PrusaSlicer's 3MF exporter writes G-code-style settings, not bare INI entries.
  const file = {
    [prusaSettings]: [
      "; generated by PrusaSlicer 2.9.2 on 2026-01-01 at 00:00:00 UTC",
      "",
      "; bed_shape = 0x0,120x0,120x160,0x160",
      "; end_gcode = ",
      "; layer_height = 0.15",
      "; start_gcode = G90\\n; vendor note a=b",
      "",
    ].join("\r\n"),
  };
  // 200 mm diagonal: the 60 mm gap is the same in both directions.
  const project = await opened(
    item(1, 190, 221) + item(2, 15, 240) + item(2, 10, 10) + item(1, 181, 40),
    file,
    "PrusaSlicer-2.9.2",
  );
  expect(project.isSlicerProject).toBe(true);
  expect(project.settings).toEqual(
    new Map([
      ["bed_shape", "0x0,120x0,120x160,0x160"],
      ["end_gcode", ""],
      ["layer_height", "0.15"],
      ["start_gcode", "G90\\n; vendor note a=b"],
    ]),
  );
  expect(project.plates.map((p) => p.origin)).toEqual([
    [0, 0],
    [180, 0],
    [0, 220],
    [180, 220],
  ]);
  expect(project.plates.map((p) => p.items.map((i) => i.index))).toEqual([[2], [3], [1], [0]]);
  expect(project.warnings).toEqual([]);
});

test("a Prusa overhang on bed three keeps all four beds and flags just that item", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,120x0,120x160,0x160" };
  const project = await opened(
    item(1, 10, 10) + item(1, 181, 40) + item(2, 115, 240) + item(1, 190, 221),
    file,
    "PrusaSlicer-2.9.2",
  );
  expect(project.plates.map((p) => p.items.map((i) => i.index))).toEqual([[0], [1], [2], [3]]);
  expect(project.plates.map((p) => p.outside)).toEqual([[], [], [2], []]);
  expect(project.plates[2]?.origin).toEqual([0, 220]);
  expect(project.warnings).toEqual([]);
});

test.each(["PrusaSlicer-2.9.2", "PrusaSlicer-2.8.1", ""])(
  "an overhang on the first Prusa bed is unambiguous with version %s",
  async (version) => {
    const file = { [prusaSettings]: "bed_shape = 0x0,120x0,120x160,0x160" };
    const project = await opened(item(1, -5, 10), file, version);
    expect(project.plates).toHaveLength(1);
    expect(project.plates[0]).toMatchObject({ origin: [0, 0], outside: [0] });
    expect(project.warnings).toEqual([]);
  },
);

test("a part that misses every Prusa bed or overlaps two still leaves the layout unresolved", async () => {
  for (const [shape, x] of [
    ["0x0,120x0,120x160,0x160", 140],
    ["0x0,15x0,15x10,0x10", 14],
  ] as const) {
    const file = { [prusaSettings]: `bed_shape = ${shape}` };
    const project = await opened(item(1, x, 0), file, "PrusaSlicer-2.9.2");
    expect(project.plates[0]).toMatchObject({ origin: null, outside: [0] });
    expect(project.warnings).toEqual([{ kind: "layout", plates: [1] }]);
  }
});

test("the Prusa gap stops at 100 mm and later beds keep their numbers when earlier beds are empty", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,300x0,300x400,0x400" };
  const project = await opened(item(1, 802, 508) + item(2, 408, 1002), file, "PrusaSlicer 2.9.1");
  expect(project.plates.map((p) => p.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(project.plates[5]?.origin).toEqual([800, 500]);
  expect(project.plates[7]?.origin).toEqual([400, 1000]);
  expect(project.plates[5]?.items[0]?.id).toBe(1);
  expect(project.plates[7]?.items[0]?.id).toBe(2);
  expect(project.warnings).toEqual([]);
});

test("pre-2.9 Prusa projects use a single row with a fifth of the width between beds", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,200x0,200x100,0x100" };
  const project = await opened(item(1, 10, 10) + item(1, 250, 10) + item(1, 490, 10), file, "PrusaSlicer-2.8.1");
  expect(project.plates.map((p) => p.origin)).toEqual([
    [0, 0],
    [240, 0],
    [480, 0],
  ]);
  expect(project.warnings).toEqual([]);
});

test("a Prusa project with no version and two plausible grids stays unresolved", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,200x0,200x100,0x100" };
  // X = 550 fits bed 3 in the old row, but bed 5 in the growing square.
  const project = await opened(item(1, 1, 0) + item(1, 550, 10), file, "");
  expect(project.isSlicerProject).toBe(true);
  expect(project.plates).toHaveLength(1);
  expect(project.plates[0]?.outside).toEqual([1]);
  expect(project.warnings).toEqual([{ kind: "layout", plates: [1] }]);
});

test("a versionless overhang that spans two beds in one plausible grid stays unresolved", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,15x0,15x10,0x10" };
  const project = await opened(item(1, 9, 0), file, "");
  expect(project.plates[0]).toMatchObject({ origin: null, outside: [0] });
  expect(project.warnings).toEqual([{ kind: "layout", plates: [1] }]);
});

test("an ambiguous row stops being plausible when another item could only be on the square grid", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,15x0,15x10,0x10" };
  const project = await opened(item(1, 9, 0) + item(2, 1, 16), file, "");
  expect(project.plates.map((p) => p.items.map((i) => i.index))).toEqual([[0], [], [1]]);
  expect(project.warnings).toEqual([]);
});

test("Prusa files without a version can still have an unambiguous second row", async () => {
  const file = { [prusaSettings]: "bed_shape = 0x0,120x0,120x160,0x160" };
  const project = await opened(item(1, 0, 0) + item(2, 20, 230), file, "");
  expect(project.plates.map((p) => p.origin)).toEqual([
    [0, 0],
    [180, 0],
    [0, 220],
  ]);
  expect(project.plates[2]?.items[0]?.id).toBe(2);
  expect(project.warnings).toEqual([]);
});

test("PrusaSlicer INI retains the authored bed and values, not guessed placement on another bed", async () => {
  const file = {
    [prusaSettings]:
      "# profile\n; source\nbed_shape = -5x-5,245x-5,245x205,-5x205\nlayer_height = 0.15\nstart_gcode = ;a=b",
  };
  const one = await opened(item(1, -5, 0), file, "PrusaSlicer-2.9.0");
  expect(one.bed).toEqual([
    [-5, -5],
    [245, -5],
    [245, 205],
    [-5, 205],
  ]);
  expect(one.settings.get("start_gcode")).toBe(";a=b");
  expect(one.warnings).toEqual([]);
  const other = await opened(item(1, 5, 2) + item(2, 510, 25) + item(1, 247, 25), file, "PrusaSlicer-2.9.0");
  expect(other.plates).toHaveLength(1);
  expect(other.plates[0]?.outside).toEqual([1, 2]);
  expect(other.warnings).toEqual([{ kind: "layout", plates: [1] }]);
});

test("a shadowed Prusa profile cannot split a JSON project's build across inferred beds", async () => {
  const path = "Metadata/Slic3r_PE.CONFIG";
  const project = await opened(item(1, 10, 10) + item(2, 250, 10), {
    [path]: "layer_height = 0.3",
    [projectSettings]: profile,
  });
  expect(project.settings.get("layer_height")).toBe("0.16");
  expect(project.plates.map((p) => p.items.map((entry) => entry.id))).toEqual([[1, 2]]);
  expect(project.plates[0]?.outside).toEqual([1]);
  expect(project.warnings).toEqual([
    { kind: "settings", path, key: null },
    { kind: "layout", plates: [1] },
  ]);
});

test("a second object table is listed without replacing the selected parts or plate assignments", async () => {
  const path = "Metadata/Slic3r_PE_model.config";
  const project = await opened(item(1, 10, 10), {
    [modelSettings]: `<config><object id="1"><metadata key="name" value="Clip"/></object>${plate(1, instance(1, 0))}</config>`,
    [path]: '<config><object id="1"><metadata key="name" value="Bracket"/></object></config>',
  });
  expect(project.objects.get(1)?.name).toBe("Clip");
  expect(project.plates[0]?.name).toBe("Kit 1");
  expect(project.warnings).toEqual([{ kind: "settings", path, key: null }]);
});

test("an unsupported PrusaSlicer 3 project reports its settings file and keeps the original placement", async () => {
  const path = "Metadata/PrusaSlicer3_project.json";
  const project = await opened(item(1, 14, 27), { [path]: '{"layer_height":0.12}' }, "PrusaSlicer-3.0.0");
  expect(project.isSlicerProject).toBe(true);
  expect(project.settings.size).toBe(0);
  expect(project.plates[0]?.items[0]?.matrix.slice(9)).toEqual([14, 27, 0]);
  expect(project.warnings).toEqual([{ kind: "settings", path, key: null }]);
});

test.each([
  "Metadata/layer_heights_profile.txt",
  "Metadata/layer_config_ranges.xml",
  "Metadata/custom_gcode_per_layer.xml",
  "Metadata/Slic3r_PE_layer_heights_profile.txt",
  "Metadata/Prusa_Slicer_layer_config_ranges.xml",
  "Metadata/Prusa_Slicer_custom_gcode_per_print_z.xml",
])("an unsupported layer file %s stays in the source and is listed even without a profile", async (path) => {
  const original = new TextEncoder().encode("uninterpreted layer data");
  const project = await opened(item(1, 12, 34), { [path]: "uninterpreted layer data" }, "");
  expect(project.isSlicerProject).toBe(true);
  expect(project.warnings).toEqual([{ kind: "settings", path, key: null }]);
  expect(project.source.metadata.get(path.toLowerCase())?.bytes).toEqual(original);
  expect(project.plates[0]?.items[0]?.parts[0]?.matrix.slice(9)).toEqual([12, 34, 0]);
});

test("layer files are listed alongside skipped profiles without guessing from unrelated attachments", async () => {
  const ranges = "METADATA/Layer_Config_Ranges.XML";
  const events = "Metadata/Prusa_Slicer_custom_gcode_per_print_z.xml";
  const project = await opened(item(1, 10, 10) + item(2, 250, 10), {
    [projectSettings]: profile,
    [prusaSettings]: "layer_height = 0.3",
    [ranges]: "<objects/>",
    [events]: '<code print_z="0.4" type="1"/>',
    "Other/layer_heights_profile.txt": "not a layer setting",
    "Metadata/notes.txt": "assembly instructions",
  });
  expect(project.settings.get("layer_height")).toBe("0.16");
  expect(project.plates.map((p) => p.items.map((entry) => entry.id))).toEqual([[1, 2]]);
  expect(project.warnings).toEqual([
    { kind: "settings", path: prusaSettings, key: null },
    { kind: "settings", path: ranges, key: null },
    { kind: "settings", path: events, key: null },
    { kind: "layout", plates: [1] },
  ]);
});

test("embedded machine, process and filament presets are reported, not selected as the active profile", async () => {
  const machine = "METADATA/Machine_Settings_1.CONFIG";
  const process = "Metadata/process_settings_2.config";
  const material = "Metadata/filament_settings_12.config";
  const machineData = JSON.stringify({ printable_area: ["0x0", "300x0", "300x300", "0x300"] });
  const project = await opened(item(1, 249, 10), {
    [projectSettings]: profile,
    [machine]: machineData,
    [process]: '{"layer_height":"0.10"}',
    [material]: '{"filament_type":["ASA"]}',
    "Metadata/process_settings_notes.config": "not a numbered preset",
    "Metadata/backup/machine_settings_1.config": "not a root preset",
    "Metadata/filament_settings_1.txt": "not a preset file",
  });
  expect(project.settings.get("layer_height")).toBe("0.16");
  expect(project.plates[0]?.outside).toEqual([0]);
  expect(project.plates[0]?.items[0]?.parts[0]?.matrix.slice(9)).toEqual([249, 10, 0]);
  expect(project.source.metadata.get(machine.toLowerCase())?.bytes).toEqual(new TextEncoder().encode(machineData));
  expect(project.warnings).toEqual([
    { kind: "settings", path: machine, key: null },
    { kind: "settings", path: process, key: null },
    { kind: "settings", path: material, key: null },
    { kind: "layout", plates: [1] },
  ]);
});

test.each([
  "Metadata/filament_sequence.json",
  "Metadata/brim_ear_points.txt",
  "Metadata/cut_information.xml",
  "Metadata/Prusa_Slicer_cut_information.xml",
  "Metadata/Prusa_Slicer_wipe_tower_information.xml",
  "Metadata/Slic3r_PE_sla_support_points.txt",
  "Metadata/Slic3r_PE_sla_drain_holes.txt",
])("unsupported project data in %s is reported without using it to place the model", async (path) => {
  const project = await opened(item(1, 14, 27), { [path]: "native settings" }, "");
  expect(project.isSlicerProject).toBe(true);
  expect(project.warnings).toEqual([{ kind: "settings", path, key: null }]);
  expect(project.plates[0]?.items[0]?.matrix.slice(9)).toEqual([14, 27, 0]);
});

test("invalid or ambiguous references report the offending table without losing any model", async () => {
  for (const record of [
    "<notconfig/>",
    "<config/>extra",
    `<config>${plate(0, instance(1, 0))}</config>`,
    `<config>${plate(1, instance(1, 1))}</config>`,
    `<config>${plate(1, instance(1, 0).replace("instance_id", "unknown"))}</config>`,
    `<config>${plate(1, instance(1, 0))}${plate(2, instance(1, 0))}</config>`,
    `<config>${plate(1, instance(1, 0))}${plate(1, instance(2, 0))}</config>`,
    `<config>${plate(1, "").replace("locked", "plater_id")}</config>`,
  ]) {
    const result = await opened(item(1, 20, 30) + item(2, 100, 50), { [modelSettings]: record });
    expect(result.warnings).toEqual([{ kind: "settings", path: modelSettings, key: null }]);
    expect(result.plates[0]?.items.map((entry) => entry.id)).toEqual([1, 2]);
  }
});

test("a damaged profile does not erase geometry, and unknown values are listed by key", async () => {
  for (const [path, value] of [
    [prusaSettings, "not a setting"],
    [prusaSettings, "; generated by PrusaSlicer 2.9.2\n\n; bad option = 1\n"],
    [projectSettings, "{"],
    [projectSettings, "[]"],
  ] as const) {
    const project = await opened(item(1, 10, 10), { [path]: value });
    expect(project.warnings).toEqual([{ kind: "settings", path, key: null }]);
    expect(project.plates[0]?.items[0]?.id).toBe(1);
  }
  const data = JSON.stringify({ layer_height: 0.18, ironing: true, unsupported: { nested: 1 } });
  const result = await opened(
    item(1, 2, 1),
    { [projectSettings]: data, [modelSettings]: "<config/>" },
    "",
    "<colorprofile/>",
  );
  expect(result.settings).toEqual(
    new Map<string, boolean | number>([
      ["layer_height", 0.18],
      ["ironing", true],
    ]),
  );
  expect(result.warnings).toEqual([
    { kind: "settings", path: projectSettings, key: "unsupported" },
    { kind: "feature", path: "3D/main.model", feature: "colorprofile" },
  ]);
});

test("a PrusaSlicer profile over the option budget is listed without partial settings", async () => {
  const options = Array.from({ length: 4096 }, (_, index) => `; option_${index} = 0`).join("\n");
  const project = await opened(item(1, 5, 5), {
    [prusaSettings]: `; generated by PrusaSlicer 2.9.2\n\n; bed_shape = 0x0,120x0,120x160,0x160\n${options}\n`,
  });
  expect(project.settings.size).toBe(0);
  expect(project.bed).toBeNull();
  expect(project.warnings).toEqual([{ kind: "settings", path: prusaSettings, key: null }]);
  expect(project.plates[0]?.items[0]?.id).toBe(1);
});

test("zero-area outlines cannot put distinct explicit plates at the same origin", async () => {
  const list = plate(1, instance(1, 0)) + plate(2, instance(1, 1));
  for (const outline of [
    ["0x0", "0x50", "0x100"],
    ["0x0", "50x50", "100x100"],
  ]) {
    const project = await opened(item(1, 0, 1) + item(1, 0, 40), {
      [projectSettings]: JSON.stringify({ printable_area: outline }),
      [modelSettings]: `<config>${list}</config>`,
    });
    expect(project.bed).toBeNull();
    expect(project.plates.map((p) => p.origin)).toEqual([[0, 0], null]);
    expect(project.warnings).toEqual([
      { kind: "settings", path: projectSettings, key: "printable_area" },
      { kind: "layout", plates: [2] },
    ]);
  }
});

test.each([
  ["METADATA/Project_Settings.config", "bed_shape", JSON.stringify({ bed_shape: "bad" })],
  ["metadata/Slic3r_PE.CONFIG", "printable_area", "printable_area = bad"],
] as const)("a bed warning names the original part %s, regardless of the key", async (path, key, value) => {
  const project = await opened(item(1, 0, 0), { [path]: value });
  expect(project.warnings).toEqual([{ kind: "settings", path, key }]);
});

test("invalid plate shapes are not used to infer positions", async () => {
  const prusa = await opened(item(1, 5, 5), { [prusaSettings]: "; bed_shape = bad" }, "PrusaSlicer-2.9.0");
  expect(prusa.warnings).toEqual([{ kind: "settings", path: prusaSettings, key: "bed_shape" }]);
  for (const point of ["bad", "0xNaN", "0x1x2", "0x999999", 17]) {
    const result = await opened(item(1, 5, 5), {
      [projectSettings]: JSON.stringify({ printable_area: [...bed, point] }),
    });
    expect(result.bed).toBeNull();
    expect(result.warnings).toEqual([{ kind: "settings", path: projectSettings, key: "printable_area" }]);
  }
});

test("hostile metadata or an excessive plate list refuses the entire package", async () => {
  expect(await read(item(1, 1, 2), { [modelSettings]: "<!DOCTYPE config><config/>" })).toEqual({
    status: "unsafe",
    at: modelSettings,
  });
  const tooMany = `<config>${"<plate/>".repeat(257)}</config>`;
  expect(await read(item(1, 1, 2), { [modelSettings]: tooMany })).toEqual({
    status: "too-large",
    at: modelSettings,
    limit: "metadata",
  });
  expect((await readPlates(new Blob(["not a ZIP"]))).status).toBe("damaged");
});

test("only toolpath-only packages have no editable plates", async () => {
  const sliced = { "Metadata/plate_1.gcode": "G1 X1 Y2" };
  expect(await read("", sliced)).toEqual({ status: "sliced" });
  expect((await opened(item(1, 10, 10), sliced)).plates[0]?.items[0]?.id).toBe(1);
});
