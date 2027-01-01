import { expect, test } from "bun:test";
import { type CatalogModel, physicalTargetCatalog } from "../catalog";
import { selectPrinter, targetModel, targetOption, targetVolume } from "../selection";

const u1 = "snapmaker-u1";
const smooth = "snapmaker-u1-smooth-pei-plate";
const stainless = "snapmaker-u1-stainless-steel-hot-end-nozzle";

test("the published catalog offers the U1 with verified drop-in options and a separate physical envelope", () => {
  expect(physicalTargetCatalog.version).toBe("2026.12.1");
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

test("a real catalog printer without a published envelope does not fall back to the reference bed", () => {
  expect(targetModel("bambu-p1s")).toMatchObject({ id: "bambu-p1s", volume: null });
  expect(targetVolume("bambu-p1s")).toBeNull();
  expect(targetModel("Snapmaker U1")).toBeUndefined();
  expect(targetModel(undefined)).toBeUndefined();
  expect(targetOption([], null)).toBeUndefined();
});

test("changing printer preserves only an identical explicitly selected option that fits", () => {
  const plate = { id: smooth, name: "Fixture plate" };
  const nozzle = { id: stainless, name: "Fixture nozzle", material: null, flow: null, diameterMicrons: 400 };
  const next: CatalogModel = { id: "fixture", name: "Fixture", volume: null, surfaces: [plate], nozzles: [nozzle] };
  const before = { modelId: u1, surfaceId: smooth, nozzleId: "not-a-fit" };
  expect(selectPrinter(next, before)).toEqual({ modelId: next.id, surfaceId: smooth, nozzleId: null });
  expect(selectPrinter(next, null)).toEqual({ modelId: next.id, surfaceId: null, nozzleId: null });
});
