import { expect, test } from "bun:test";
import { type CatalogModel, type CatalogSurface, physicalTargetCatalog } from "../catalog";
import { selectPrinter, targetModel, targetOption, targetVolume } from "../selection";

const u1 = "snapmaker-u1";
const smooth = "snapmaker-u1-smooth-pei-plate";
const stainless = "snapmaker-u1-stainless-steel-hot-end-nozzle";

test("the published catalog offers the U1 with verified drop-in options and a separate physical envelope", () => {
  expect(physicalTargetCatalog.version).toBe("2027.1.1");
  const printer = targetModel(u1);
  expect(targetOption(printer?.surfaces, smooth)).toMatchObject({ id: smooth });
  expect(printer?.nozzles).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: expect.stringContaining("Stainless Steel"), diameterMicrons: 400 }),
    ]),
  );
  expect(targetVolume(u1)).toMatchObject({
    kind: "target",
    volume: {
      outlineMm: [
        [0, 0],
        [270, 0],
        [270, 270],
        [0, 270],
      ],
      heightMm: 270,
    },
  });
  expect(targetVolume(u1)).toBe(targetVolume(u1));
});

test("the U1 offers smooth, textured and satin appearances from the published surface vocabulary", () => {
  const surfaces = targetModel(u1)?.surfaces;
  expect(targetOption(surfaces, smooth)?.finish).toBe("smooth");
  expect(targetOption(surfaces, "snapmaker-u1-textured-pei-plate")?.finish).toBe("textured");
  expect(targetOption(surfaces, "snapmaker-u1-graphic-effect-plate")?.finish).toBe("textured");
  expect(targetOption(surfaces, "darkmoon-g10:u1")?.finish).toBe("smooth");
  expect(targetOption(surfaces, "darkmoon-satin:u1")?.finish).toBe("satin");
});

test("a two-sided plate gets a finish only when both sides have the same supported appearance", () => {
  const artisan = targetModel("snapmaker-artisan")?.surfaces;
  expect(targetOption(artisan, "snapmaker-artisan-dual-textured-pei-sheet")?.finish).toBe("textured");
  expect(targetOption(artisan, "snapmaker-artisan-textured-smooth-pei-sheet")?.finish).toBeNull();
  const j1 = targetModel("snapmaker-j1")?.surfaces;
  expect(targetOption(j1, "snapmaker-j1-pei-glass-plate")?.finish).toBeNull();
});

test("a real catalog printer without a published envelope does not fall back to the reference bed", () => {
  expect(targetModel("bambu-p1s")).toMatchObject({ id: "bambu-p1s", volume: null });
  expect(targetVolume("bambu-p1s")).toBeNull();
  expect(targetModel("Snapmaker U1")).toBeUndefined();
  expect(targetModel(undefined)).toBeUndefined();
  expect(targetOption([], null)).toBeUndefined();
});

test("changing printer preserves only an identical explicitly selected option that fits", () => {
  const plate: CatalogSurface = { id: smooth, name: "Fixture plate", finish: "smooth" };
  const nozzle = { id: stainless, name: "Fixture nozzle", material: null, flow: null, diameterMicrons: 400 };
  const next: CatalogModel = {
    id: "fixture",
    name: "Fixture",
    brand: { id: "maker", name: "Maker" },
    volume: null,
    surfaces: [plate],
    nozzles: [nozzle],
  };
  const before = { modelId: u1, surfaceId: smooth, nozzleId: "not-a-fit" };
  expect(selectPrinter(next, before)).toEqual({ modelId: next.id, surfaceId: smooth, nozzleId: null });
  expect(selectPrinter(next, null)).toEqual({ modelId: next.id, surfaceId: null, nozzleId: null });
});
