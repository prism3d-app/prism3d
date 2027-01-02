import { expect, test } from "bun:test";
import { targetModel } from "../../physical-target/selection";
import { profileValues } from "../../settings/profile-values";
import data from "../defaults.json";
import { genericSetup, matchingBase, nozzleChoices } from "../generic";
import { isPrintSetup, savedBase } from "../snapshot";
import { a1 } from "./generic";

test("the released A1 profile supplies actual process defaults and distinct source pins", () => {
  const setup = genericSetup(a1, "pla");
  const profile = profileValues(a1, setup);
  expect(profile?.defaults).toEqual({
    height: 0.2,
    firstHeight: 0.2,
    walls: 2,
    top: 5,
    bottom: 3,
    seam: "Aligned",
    pattern: "Grid",
    density: 15,
    width: 0.42,
    overlap: 15,
    support: false,
    style: "Automatic",
    brim: "Automatic",
    outerSpeed: 200,
    innerSpeed: 300,
    travel: 700,
  });
  expect(profile?.name).toBe("0.20 mm Standard");
  expect(profile?.base).toMatchObject({
    manifestSha256: "975c9cc6b4db964b5d509c19f509aa87b589ec9eaecb3e662af211a155daf448",
    match: { sha256: "8242f69c6e5aae3835b7db25041d725ee019e21ee5c08dca30f4528a6776242d" },
    machine: { scope: "machine" },
    filament: { scope: "filament" },
    process: {
      scope: "process",
      revision: "37b8262fb69d520d4350a247476e72b22ea8a3bf",
      settings: {
        "wall-loops.shell": { source: { key: "wall_loops", chain_index: 0 } },
        "overlap.wall": { basis: "bambu-studio:wall-inset" },
      },
    },
  });
});

test("each published tuple has an explicit diameter choice and a complete offline editing base", () => {
  expect(data.defaults).toHaveLength(167);
  for (const { printerId: modelId, nozzleMicrons, materialId, sha256 } of data.defaults) {
    const printer = targetModel(modelId);
    if (!printer) throw new Error(modelId);
    const variants = nozzleChoices(printer).filter(
      (row) => row.id.startsWith("diameter:") && row.diameterMicrons === nozzleMicrons,
    );
    expect(variants.length).toBeGreaterThan(0);
    for (const { id: nozzleId } of variants) {
      const target = { modelId, nozzleId, surfaceId: null };
      const setup = genericSetup(target, materialId);
      expect(isPrintSetup(setup)).toBe(true);
      expect(profileValues(target, setup)?.base.match.sha256).toBe(sha256);
    }
  }
});

test("a missing, mismatched or modified snapshot never selects the current release instead", () => {
  const setup = genericSetup(a1, "pla");
  expect(savedBase({ ...setup, snapshot: null })).toBeUndefined();
  expect(savedBase({ ...setup, materialId: "petg" })).toBeUndefined();
  expect(savedBase({ ...setup, snapshot: `${setup.snapshot} ` })).toBeUndefined();
  expect(matchingBase({ ...a1, nozzleId: "diameter:600" }, setup)).toBeUndefined();
  expect(matchingBase({ ...a1, modelId: "bambu-a1-mini" }, setup)).toBeUndefined();
  expect(genericSetup({ ...a1, nozzleId: "diameter:401" }, "pla").snapshot).toBeNull();
  expect(genericSetup(a1, "pla-basic").snapshot).toBeNull();
  expect(isPrintSetup({ materialId: "pla", snapshot: {} })).toBe(false);
  expect(isPrintSetup({ materialId: "pla", snapshot: "x".repeat(131073) })).toBe(false);
});
