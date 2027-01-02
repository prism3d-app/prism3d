import { expect, test } from "bun:test";
import type { Setting } from "@prism3d/slicer-sdk/protocol";
import type { ForeignRow } from "../../import/foreign";
import { description } from "../../local/__tests__/metadata";
import type { ProfileOffer } from "../../profiles/offers";
import type { Binding } from "../intent";
import { draftIntents, foreignIntents, nativeIntents } from "../source-intent";
import { translate } from "../translation";

const width: Binding = {
  scope: "process",
  key: "external",
  meaning: "line-width",
  role: "outer-wall",
  local: true,
  unit: "mm",
  automatic: 0,
};
const walls: Binding = {
  scope: "process",
  key: "shells",
  meaning: "wall-loops",
  role: "shell",
  local: true,
  unit: "count",
};
const numeric = (key: string, unit: string, max = 1): Setting => ({
  scope: "process",
  key,
  type: "number",
  unit,
  min: 0,
  max,
});
const target: ProfileOffer = {
  selection: { distributionId: "one", slots: 1, key: "target" },
  native: description.selection,
  modelId: "fixture",
  materials: [0],
  fields: [width, walls],
  rules: [numeric("external", "mm"), numeric("shells", "count", 8)],
};
const file = (rows: ForeignRow[]) => foreignIntents({ rows, truncated: false }, 4);
const process = { key: "wall_loops", value: "3" };
const outer = { key: "outer_wall_line_width", value: "0.42" };
const region = { ...outer, plate: 4, id: "i3.p0.f12" };

test("draft fields bind by meaning, role and unit, never by the spelling of a native key", () => {
  const fields: Binding[] = [
    ...target.fields,
    { ...walls, key: "height", meaning: "layer-height", role: "first", unit: "mm" },
    { ...walls, key: "fill", meaning: "density", role: "sparse", unit: "percent" },
  ];
  const rules = [...(target.rules ?? []), numeric("height", "mm"), numeric("fill", "percent", 100)];
  const rows = draftIntents({ height: 0.2, walls: 4, width: 0.42 }, { density: 35, walls: "3" });
  const result = translate(rows, { ...target, fields, rules });
  expect(result.translated.global).toEqual({ shells: 4, external: 0.42 });
  expect(result.translated.plate).toEqual({ fill: 35 });
  expect(result.comparisons[0]).toMatchObject({ key: "height", outcome: "unsupported", original: 0.2 });
  expect(result.comparisons.at(-1)).toMatchObject({ key: "walls", outcome: "invalid", original: "3" });
});

test("fixed width and sparse exceptions stay on the source plate, part and exact volume", () => {
  const rows = file([
    outer,
    process,
    { ...process, plate: 1, value: 6 },
    { ...process, plate: 4, value: 5 },
    { ...process, plate: 4, id: "i3", value: 4 },
    region,
    { key: "scarf_joint_seam", value: "contour" },
  ]);
  const checked = translate(rows, target);
  expect(checked.blocked).toBe(false);
  expect(checked.translated).toMatchObject({
    global: { external: 0.42, shells: 3 },
    plate: { shells: 5 },
    local: { i3: { shells: 4 }, "i3.p0.f12": { external: 0.42 } },
  });
  expect(checked.comparisons.at(-1)).toMatchObject({ original: "contour", outcome: "unsupported" });
  const reset = translate(rows, target, {});
  expect(reset.translated.global).toEqual({});
  expect(reset.comparisons[0]).toMatchObject({ outcome: "existing", existing: null });
});

test("only a reviewed matching reference permits percentages; absolute and automatic stay distinct", () => {
  const fields: Binding[] = [{ ...width, unit: "%", relativeTo: "layer-height" }];
  const relative = { ...target, fields, rules: [numeric("external", "%", 300)] };
  const nozzle = file([{ ...outer, value: "100%" }]);
  expect(translate(nozzle, relative).comparisons[0]?.outcome).toBe("mode");
  expect(translate(nozzle, relative).translated.global).toEqual({});
  const layer = file([{ key: "external_perimeter_extrusion_width", value: "100%" }]);
  expect(translate(layer, relative).translated.global).toEqual({ external: 100 });
  expect(translate(file([{ ...outer, value: 0 }]), target).comparisons[0]?.outcome).toBe("mode");
  const original = nativeIntents(
    target,
    { external: 0 },
    {
      distributionId: "one",
      process: {},
      local: {},
      machine: {},
      filaments: [{}],
    },
  );
  expect(original[0]?.value).toEqual({ mode: "automatic" });
  expect(translate(original, relative).translated.global).toEqual({ external: 0 });
});

test("missing region support blocks rather than flattening, guessing or widening scope", () => {
  const rows = file([region]);
  const plateOnly: Binding = {
    scope: "process",
    key: "external",
    meaning: "line-width",
    role: "outer-wall",
    unit: "mm",
  };
  for (const fields of [[], [plateOnly], [{ ...width, role: "general" }], [width, width]]) {
    const result = translate(rows, { ...target, fields });
    expect(result.blocked).toBe(true);
    expect(result.translated).toMatchObject({ global: {}, plate: {}, local: {} });
  }
});

test("density is an absolute percentage, not a width relative to a nozzle or layer", () => {
  const fields: Binding[] = [
    { ...walls, meaning: "density", role: "sparse", key: "infill", unit: "percent" },
    { ...walls, meaning: "solid-layers", role: "top", key: "cap" },
    { ...walls, meaning: "solid-layers", role: "bottom", key: "base" },
  ];
  const rules = [numeric("infill", "percent", 100), numeric("cap", "count", 8), numeric("base", "count", 8)];
  const rows = file([
    { ...region, key: "sparse_infill_density", value: "35%" },
    { key: "top_solid_layers", value: "4" },
    { key: "bottom_shell_layers", value: "3" },
  ]);
  expect(translate(rows, { ...target, fields, rules }).translated).toMatchObject({
    global: { cap: 4, base: 3 },
    local: { "i3.p0.f12": { infill: 35 } },
  });
});

test("ambiguous aliases, invalid values and unreviewed keys cannot win by order or same spelling", () => {
  const rows = file([
    process,
    { key: "perimeters", value: 4 },
    { ...outer, value: 2 },
    { key: "shells", value: 1 },
    { key: "layer_height", value: "0.12" },
    { ...process, plate: 4, value: "2.5" },
  ]);
  const result = translate(rows, target);
  expect(result.comparisons.map((row) => row.outcome)).toEqual([
    "ambiguous",
    "ambiguous",
    "invalid",
    "unsupported",
    "unsupported",
    "unsupported",
  ]);
  expect(result.translated.global).toEqual({});
  const duplicate = {
    ...target,
    fields: [walls, { ...walls, key: "copy" }],
    rules: [...(target.rules ?? []), numeric("copy", "count", 8)],
  };
  expect(translate(file([process]), duplicate).comparisons[0]?.outcome).toBe("ambiguous");
});
