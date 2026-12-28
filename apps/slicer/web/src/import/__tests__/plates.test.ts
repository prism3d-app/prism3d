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

test("the same two beds can be stacked instead of side by side", async () => {
  const list = plate(1, instance(1, 0)) + plate(2, instance(1, 1));
  const project = await opened(item(1, 1, 5) + item(1, 10, -100), {
    [modelSettings]: `<config>${list}</config>`,
    [projectSettings]: profile,
  });
  expect(project.plates.map((p) => p.origin)).toEqual([
    [0, 0],
    [0, -120],
  ]);
  expect(project.warnings).toEqual([]);
});

test("a row-spacing mismatch keeps the whole plate together and flags the object outside its bed", async () => {
  const list = [1, 2, 3, 4].map((n) => plate(n, instance(1, n - 1) + (n === 3 ? instance(2, 0) : ""))).join("");
  const project = await opened(
    item(1, 2, 1) + item(1, 250, 6) + item(1, 15, -125) + item(1, 250, -115) + item(2, 20, -100),
    { [modelSettings]: `<config>${list}</config>`, [projectSettings]: profile },
    "OrcaSlicer-1.9.0",
  );
  expect(project.plates.map((p) => p.origin)).toEqual([[0, 0], [240, 0], null, [240, -120]]);
  const third = project.plates[2];
  expect(third?.items.map((i) => i.matrix.slice(9))).toEqual([
    [15, -125, 0],
    [20, -100, 0],
  ]);
  expect(third?.outside).toEqual([2]);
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
  const project = await opened(item(1, -20, 11), {}, "");
  expect(project.application).toBeNull();
  expect(project.bed).toBeNull();
  expect(project.settings.size).toBe(0);
  expect(project.plates).toHaveLength(1);
  expect(project.plates[0]?.items[0]?.matrix.slice(9)).toEqual([-20, 11, 0]);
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
  const other = await opened(item(1, 5, 2) + item(2, 510, 25), file, "PrusaSlicer-2.9.0");
  expect(other.plates).toHaveLength(1);
  expect(other.plates[0]?.outside).toEqual([1]);
  expect(other.warnings).toEqual([{ kind: "layout", plates: [1] }]);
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

test("invalid plate shapes are not used to infer positions", async () => {
  const prusa = await opened(item(1, 5, 5), { [prusaSettings]: "bed_shape = bad" }, "PrusaSlicer-2.9.0");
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
