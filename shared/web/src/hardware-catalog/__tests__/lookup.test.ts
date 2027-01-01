import { expect, test } from "bun:test";
import { type CatalogPart, catalogParts, type PartCatalog } from "../catalog";
import { partCatalog } from "../lookup";

const nozzle: CatalogPart = {
  id: "example-nozzle",
  kind: "nozzle",
  brandId: "example-tools",
  brand: "Example Tools",
  name: "Workshop nozzle",
  sizes: [
    {
      variant: "regular",
      name: null,
      nozzleDiameterMm: 0.4,
      plateFormat: null,
      plateDimensions: null,
      material: "brass",
      flow: null,
    },
    {
      variant: "large",
      name: null,
      nozzleDiameterMm: 0.6,
      plateFormat: null,
      plateDimensions: null,
      material: null,
      flow: null,
    },
  ],
  fit: [],
  limits: [],
  stores: [],
};
const plate: CatalogPart = {
  id: "example-plate",
  kind: "plate",
  brandId: "example-tools",
  brand: "Example Tools",
  name: "Workshop plate",
  sizes: [
    {
      variant: null,
      name: null,
      nozzleDiameterMm: null,
      plateFormat: "example-bed",
      plateDimensions: { widthMm: 260, depthMm: 250 },
      material: null,
      flow: null,
    },
  ],
  fit: [
    {
      printerId: "example-printer",
      level: "drop-in",
      printerVariants: [],
      positions: [],
      maxUnits: null,
      variant: null,
      condition: null,
    },
  ],
  limits: [],
  stores: [],
};
const release: PartCatalog = {
  parts: [nozzle, plate],
  factoryParts: [
    {
      printerId: "example-printer",
      variant: "dual",
      fittings: [
        {
          partId: nozzle.id,
          position: "tool.1.nozzle",
          nozzleDiameterMm: 0.4,
          material: "brass",
          flow: null,
          condition: null,
        },
      ],
    },
  ],
};
const catalog = partCatalog(release);

test("part search intersects brand, kind and a published diameter without duplicating a part", () => {
  for (const mm of [0.4, 0.6]) {
    expect(catalog.search({ brand: " EXAMPLE TOOLS ", kind: "nozzle", size: { kind: "diameter", mm } })).toEqual([
      nozzle,
    ]);
  }
  expect(catalog.search({ brand: "example-tools", kind: "nozzle", size: { kind: "diameter", mm: 0.8 } })).toEqual([]);
  expect(catalog.search({ brand: "other", kind: "nozzle" })).toEqual([]);
  expect(catalog.search({ brand: "example-tools", kind: "plate", size: { kind: "diameter", mm: 0.4 } })).toEqual([]);
});

test("part search uses the catalog's plate format or exact size variant", () => {
  expect(catalog.search({ size: { kind: "plate-format", id: "example-bed" } })).toEqual([plate]);
  expect(catalog.search({ size: { kind: "plate-dimensions", widthMm: 260, depthMm: 250 } })).toEqual([plate]);
  expect(catalog.search({ size: { kind: "plate-dimensions", widthMm: 250, depthMm: 260 } })).toEqual([]);
  expect(catalog.search({ size: { kind: "variant", id: "large" } })).toEqual([nozzle]);
});

test("a known part with unpublished facts differs from an unknown part", () => {
  expect(catalog.get(nozzle.id)).toEqual(nozzle);
  expect(catalog.get("unknown")).toBeNull();
});

test("factory lookup returns an exact declared setup and does not treat a fit as a fitting", () => {
  expect(catalog.factorySetup("example-printer", "dual")?.fittings.map(({ partId }) => partId)).toEqual([nozzle.id]);
  expect(catalog.factorySetup("example-printer")).toBeNull();
  expect(catalog.factorySetup("other", "dual")).toBeNull();
});

test("the bundled release has a U1 factory plate and exposes the same canonical ID used by Slicer", () => {
  const plateId = "snapmaker-u1-textured-pei-plate";
  expect(catalogParts.factorySetup("snapmaker-u1")?.fittings.find(({ position }) => position === "bed")?.partId).toBe(
    plateId,
  );
  expect(catalogParts.get(plateId)).toMatchObject({ kind: "plate", brandId: "snapmaker" });
});
