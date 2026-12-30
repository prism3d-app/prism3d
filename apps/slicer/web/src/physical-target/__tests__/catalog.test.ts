import { expect, test } from "bun:test";
import { physicalTargetCatalog } from "../catalog";
import { type PhysicalTargetSelection, validatePhysicalTarget } from "../selection";

const mini: PhysicalTargetSelection = {
  modelId: "bambu-a1-mini",
  surfaceId: "smooth-pei",
  nozzleDiameterMicrons: 400,
  nozzleMaterial: "stainless-steel",
  nozzleFlow: "standard",
};
const p1s: PhysicalTargetSelection = {
  modelId: "bambu-p1s",
  surfaceId: "bambu-engineering",
  nozzleDiameterMicrons: 600,
  nozzleMaterial: "hardened-steel",
  nozzleFlow: "standard",
};

test("the A1 mini manual setup resolves the full square at machine origin", () => {
  expect(validatePhysicalTarget(mini)).toMatchObject({
    status: "ready",
    model: {
      id: "bambu-a1-mini",
      volume: {
        outlineMm: [
          [0, 0],
          [180, 0],
          [180, 180],
          [0, 180],
        ],
        keepOutsMm: [],
        heightMm: 180,
      },
    },
    surface: { id: "smooth-pei" },
    nozzle: { diameterMicrons: 400, material: "stainless-steel", flow: "standard" },
  });
});

test("the P1S manual setup retains the stock cutter keep-out and the stock height, not travel height", () => {
  expect(validatePhysicalTarget(p1s)).toMatchObject({
    status: "ready",
    model: {
      id: "bambu-p1s",
      volume: {
        outlineMm: [
          [0, 0],
          [256, 0],
          [256, 256],
          [0, 256],
        ],
        keepOutsMm: [
          [
            [0, 0],
            [18, 0],
            [18, 28],
            [0, 28],
          ],
        ],
        heightMm: 250,
      },
    },
    surface: { id: "bambu-engineering" },
    nozzle: { diameterMicrons: 600, material: "hardened-steel", flow: "standard" },
  });
});

test("both manual model choices expose the documented pairs and a separate factory suggestion", () => {
  const nozzles = [
    { diameterMicrons: 200, material: "stainless-steel", flow: "standard" },
    { diameterMicrons: 400, material: "stainless-steel", flow: "standard" },
    { diameterMicrons: 400, material: "hardened-steel", flow: "standard" },
    { diameterMicrons: 600, material: "hardened-steel", flow: "standard" },
    { diameterMicrons: 800, material: "hardened-steel", flow: "standard" },
  ];
  const factoryDefaults = {
    surface: { id: "textured-pei" },
    nozzle: { diameterMicrons: 400, material: "stainless-steel", flow: "standard" },
  };
  expect(physicalTargetCatalog.models).toMatchObject([
    { id: "bambu-a1-mini", surfaces: [{ id: "textured-pei" }, { id: "smooth-pei" }], nozzles, factoryDefaults },
    { id: "bambu-p1s", surfaces: [{ id: "textured-pei" }, { id: "bambu-engineering" }], nozzles, factoryDefaults },
  ]);
});

test.each([
  [{ modelId: null }, "model"],
  [{ surfaceId: null }, "surface"],
  [{ nozzleDiameterMicrons: null }, "nozzle"],
  [{ nozzleMaterial: null }, "nozzle"],
  [{ nozzleFlow: null }, "nozzle"],
] satisfies [Partial<PhysicalTargetSelection>, "model" | "surface" | "nozzle"][])(
  "missing %o remains unknown",
  (missing, field) => {
    expect(validatePhysicalTarget({ ...mini, ...missing })).toEqual({ status: "unknown", field });
  },
);

test.each(["other-moonraker", "Bambu Lab A1 mini", "bambu-a1"])(
  "model input %s cannot substitute for an exact supported Printers ID",
  (modelId) => {
    expect(validatePhysicalTarget({ ...mini, modelId })).toEqual({ status: "unsupported", field: "model" });
  },
);

test("switching to a model that excludes the chosen surface requires an explicit correction", () => {
  const switched = { ...p1s, modelId: "bambu-a1-mini" };
  expect(validatePhysicalTarget(switched)).toEqual({ status: "unsupported", field: "surface" });
  expect(validatePhysicalTarget({ ...switched, surfaceId: "textured-pei" })).toMatchObject({
    status: "ready",
    model: { id: "bambu-a1-mini" },
    surface: { id: "textured-pei" },
    nozzle: { diameterMicrons: 600, material: "hardened-steel" },
  });
});

test.each([
  { nozzleDiameterMicrons: 500 },
  { nozzleDiameterMicrons: 200, nozzleMaterial: "hardened-steel" },
  { nozzleFlow: "high-flow" },
] satisfies Partial<PhysicalTargetSelection>[])("nozzle %o is not a supported combination", (nozzle) => {
  expect(validatePhysicalTarget({ ...mini, ...nozzle })).toEqual({ status: "unsupported", field: "nozzle" });
});

test("the alternate material at the same diameter is not replaced by factory stainless steel", () => {
  expect(validatePhysicalTarget({ ...mini, nozzleMaterial: "hardened-steel" })).toMatchObject({
    status: "ready",
    nozzle: { diameterMicrons: 400, material: "hardened-steel", flow: "standard" },
  });
});
