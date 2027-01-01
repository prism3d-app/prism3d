import { expect, test } from "bun:test";
import { EDITABLE_PATH } from "../../import/editable-manifest";
import { OpenModel } from "../open-model";
import { type FromWorker, WorkerSide } from "../worker-side";
import { mesh, plate, plateProject } from "./plate-project";

const profile = "Metadata/project_settings.config";
const table = "Metadata/model_settings.config";
const root = "3D/a.model";
const body = mesh(7, "");
const field = (key: string, value: string) => `<metadata key="${key}" value="${value}"/>`;
const model = (
  copies: number,
  resources = body,
) => `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <metadata name="Application">Unverified generator</metadata><resources>${resources}</resources>
  <build>${'<item objectid="7"/>'.repeat(copies)}</build></model>`;

async function open(extra: Record<string, string>) {
  const replies: FromWorker[] = [];
  const worker = new WorkerSide((message) => replies.push(message));
  await worker.receive({ type: "open", name: "source.3mf", file: await plateProject(body, "", extra) });
  const [reply] = replies;
  if (reply?.type !== "opened" || reply.result.status !== "ready") throw new Error(JSON.stringify(reply));
  return reply.result;
}

test("the model worker preserves source scopes and separate IDs for repeated instances and mesh leaves", async () => {
  const assembly = `${mesh(2, "")}<object id="7"><components>
    <component objectid="2"/><component objectid="2"/></components></object>`;
  const object = `<object id="7">${field("name", "Collar")}${field("wall_loops", "5")}
    <part id="2" subtype="normal_part">${field("outer_wall_line_width", "100%")}</part>
    <part id="2" subtype="modifier_part">${field("name", "Inset")}${field("sparse_infill_density", "35%")}</part>
  </object>`;
  const first = plate(4, [1]).replace("<plate>", `<plate>${field("wall_loops", "4")}`);
  const file = await plateProject(assembly, "", {
    [root]: model(2, assembly),
    [profile]: JSON.stringify({
      wall_loops: 3,
      outer_wall_line_width: "0.42",
      scarf_joint_seam: "contour",
      ironing: false,
      flush_volumes_matrix: [0, "42.5", 15, "0"],
    }),
    [table]: `<config>${object}${plate(8, [0])}${first}</config>`,
  });
  const session = new OpenModel("Collars.3mf", file);
  try {
    const ready = await session.opened;
    if (ready?.status !== "ready") throw new Error(JSON.stringify(ready));
    expect(ready.application).toBe("Unverified generator");
    expect(ready.foreign).toEqual({
      rows: [
        { key: "wall_loops", value: 3 },
        { key: "outer_wall_line_width", value: "0.42" },
        { key: "scarf_joint_seam", value: "contour" },
        { key: "ironing", value: false },
        { key: "wall_loops", value: "4", plate: 4 },
        { key: "wall_loops", value: "5", plate: 4, id: "i1", name: "Collar" },
        { key: "outer_wall_line_width", value: "100%", plate: 4, id: "i1.p0.f0" },
        { key: "sparse_infill_density", value: "35%", plate: 4, id: "i1.p1.f0", name: "Inset" },
        { key: "wall_loops", value: "5", plate: 8, id: "i0", name: "Collar" },
        { key: "outer_wall_line_width", value: "100%", plate: 8, id: "i0.p0.f0" },
        { key: "sparse_infill_density", value: "35%", plate: 8, id: "i0.p1.f0", name: "Inset" },
      ],
      purge: [0, 42.5, 15, 0],
      truncated: false,
    });
  } finally {
    session.close();
  }
}, 20_000);

test("structural fields, preset names, instructions and private data stay out of the source table", async () => {
  const result = await open({
    [profile]: JSON.stringify({
      printer_model: "Fixture",
      print_settings_id: "Draft",
      machine_start_gcode: "M112",
      post_process: "run",
      print_host: "example",
      api_key: 42,
      password: "draft",
      generator: "Example",
      support_speed: "M112",
      scarf_joint_seam: "PRINT_START",
      wall_loops: "3\nM112",
      outer_wall_line_width: "/private/file",
      layer_height: "https://example.invalid",
      fill_density: ["25%"],
      seam_position: "aligned",
    }),
    [table]: `<config><object id="7">${field("name", "C:\\private\\part")}${field("extruder", "2")}
      ${field("script", "M112")}${field("source_file", "model.stl")}${field("perimeters", "3")}</object>
      ${plate(1, [0, 1, 2])}</config>`,
  });
  expect(result.foreign).toEqual({
    rows: [
      { key: "seam_position", value: "aligned" },
      { key: "perimeters", value: "3", id: "i0", plate: 1 },
      { key: "perimeters", value: "3", id: "i1", plate: 1 },
      { key: "perimeters", value: "3", id: "i2", plate: 1 },
    ],
    truncated: false,
  });
});

test("editable manifests take precedence over retained vendor settings, even with a generator hint", async () => {
  const result = await open({
    [root]: model(1),
    [table]: "<config/>",
    [profile]: JSON.stringify({ perimeters: 4, flush_volumes_matrix: [0, 10, 20, 0] }),
    [EDITABLE_PATH]: JSON.stringify({
      version: 1,
      nextPlate: 2,
      nextCopy: 1,
      origins: [{ name: "original.3mf" }],
      plates: [
        {
          id: "plate1",
          name: null,
          locked: false,
          plan: null,
          parts: [{ item: 0, object: 7, source: 0, locked: false }],
        },
      ],
    }),
  });
  expect(result.document).toMatchObject({ plates: [{ plan: null }] });
  expect(result).not.toHaveProperty("foreign");
  expect(result).not.toHaveProperty("application");
});

test("a collapsed Prusa volume cannot take the next volume's retained face address", async () => {
  const range = (index: number, value: string) =>
    `<volume firstid="${index}" lastid="${index}">${field("fill_density", value)}</volume>`;
  const faces = body.replace(
    "</triangles>",
    '<triangle v1="0" v2="0" v3="1"/><triangle v1="2" v2="1" v3="0"/></triangles>',
  );
  const result = await open({
    [root]: model(1, faces),
    [table]: `<config><object id="7">${range(0, "5%")}${range(1, "15%")}${range(2, "25%")}</object></config>`,
  });
  expect(result.foreign).toEqual({
    rows: [
      { key: "fill_density", value: "5%", plate: 1, id: "i0.p0.f0" },
      { key: "fill_density", value: "25%", plate: 1, id: "i0.p0.f1" },
    ],
    truncated: false,
  });
});

test("malformed, ambiguous or nonnumeric matrices cannot manufacture a route or partial matrix", async () => {
  for (const value of [[], [0, 1, 0], [0, -1, 0, 0], [0, false, 3, 0], "0,,3,0", "0,1e400,2,0", "0,0x10,2,0"]) {
    const result = await open({ [profile]: JSON.stringify({ flush_volumes_matrix: value }) });
    expect(result).not.toHaveProperty("foreign");
  }
  const result = await open({
    [profile]: JSON.stringify({ flush_volumes_matrix: [0, 20, 30, 0], wiping_volumes_matrix: [0, 15, 20, 0] }),
  });
  expect(result).not.toHaveProperty("foreign");
});

test("a matrix alone is relevant and preserves off-diagonal order", async () => {
  const result = await open({ [profile]: JSON.stringify({ flush_volumes_matrix: ["0", 12, 87, 0] }) });
  expect(result.foreign).toEqual({ rows: [], purge: [0, 12, 87, 0], truncated: false });
});

test("over-budget fields, profiles and purge matrices are never shortened into usable values", async () => {
  for (const values of [
    { ["a".repeat(65)]: 0 },
    { wall_loops: "3".repeat(129) },
    { wall_loops: "3".repeat(132_000) },
    { wiping_volumes_matrix: "0,".repeat(5000) },
    { flush_volumes_matrix: [0, "1".repeat(33), 0, 0] },
    { flush_volumes_matrix: Array(289).fill(0) },
    { flush_volumes_matrix: Array(1089).fill(0) },
    Object.fromEntries(Array.from({ length: 4097 }, (_, i) => [`key_${i}`, i])),
  ]) {
    const result = await open({ [profile]: JSON.stringify(values) });
    expect(result.foreign).toEqual({ rows: [], truncated: true });
  }
});

test("malformed source tables do not invent local overrides or discard the global scalars", async () => {
  const result = await open({ [table]: "<config><object", [profile]: '{"layer_height":0.16}' });
  expect(result.warnings).toBe(1);
  expect(result.foreign).toEqual({ rows: [{ key: "layer_height", value: 0.16 }], truncated: false });
});

function copies(count: number, metadata: string) {
  return open({ [root]: model(count), [table]: `<config><object id="7">${metadata}</object></config>` });
}

test("repeated occurrences stop at the row limit without confusing their source indices", async () => {
  const result = await copies(1025, field("ironing", "1"));
  expect(result.foreign?.truncated).toBe(true);
  expect(result.foreign?.rows).toHaveLength(1024);
  expect(result.foreign?.rows.at(-1)).toEqual({ key: "ironing", value: "1", plate: 1, id: "i1023" });
});

test("large repeated labels count toward the total UTF-8 budget, and oversize labels are omitted", async () => {
  const result = await copies(900, field("name", "模型".repeat(45)) + field("perimeters", "3"));
  expect(result.foreign?.truncated).toBe(true);
  expect(result.foreign?.rows.length).toBeGreaterThan(100);
  expect(new TextEncoder().encode(JSON.stringify(result.foreign)).length).toBeLessThanOrEqual(64 * 1024);
  const long = await copies(1, field("name", "x".repeat(1000)) + field("perimeters", "3"));
  expect(long.foreign).toEqual({ rows: [{ key: "perimeters", value: "3", plate: 1, id: "i0" }], truncated: true });
});

test("repeated metadata without eligible rows is also work-bounded", async () => {
  const metadata = Array.from({ length: 256 }, (_, i) => field(`private_${i}`, "hidden")).join("");
  expect(await copies(1, metadata)).not.toHaveProperty("foreign");
  expect((await copies(600, metadata)).foreign).toEqual({ rows: [], truncated: true });
});

test("command-shaped object names are not sent as setting labels", async () => {
  for (const name of ["PRINT_START", "M112", "G1 X0"]) {
    const result = await copies(1, field("name", name) + field("support_speed", "45"));
    expect(result.foreign?.rows).toEqual([{ key: "support_speed", value: "45", plate: 1, id: "i0" }]);
  }
});
