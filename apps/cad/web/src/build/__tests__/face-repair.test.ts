import { expect, test } from "bun:test";
import type { Design } from "../../design/design";
import type { Body, FaceForm } from "../../engine/engine";
import { Builder } from "../builder";
import { brokenDesign, mounted, repairTarget, repairTypes, tube } from "./face-steps";
import { cutting, OtherEngine, slotted } from "./steps";

async function buildFailed(design: Design, engine = new OtherEngine()) {
  const built = await new Builder(engine, repairTypes).build(design);
  if (!built || built.ok) throw new Error("Expected a failed build");
  return built;
}

test("the repair scene comes from immediately before the first failure, not the final layer", async () => {
  const failed = await buildFailed(brokenDesign);
  expect(failed.repair?.target).toEqual(repairTarget);
  expect(failed.repair?.draw().map(({ id }) => id)).toEqual(["s_tube/1"]);
});

test("a split face with an ambiguous old reference can be replaced", async () => {
  const ambiguous = { kind: "face", face: "s_plate/end" };
  const first = { kind: "face", face: "s_plate/start" };
  const failed = await buildFailed({ ...slotted, steps: [...slotted.steps, mounted(ambiguous, first)] });
  expect(failed.failures.get("s_mount")).toEqual({ reason: "ambiguous", field: "input.fixings.1.on" });
  expect(failed.repair?.target).toEqual(repairTarget);
});

test("even a repairable later failure cannot offer repair before an impossible first step", async () => {
  const failed = await buildFailed({
    ...brokenDesign,
    steps: [tube("0 mm"), ...brokenDesign.steps].map((step, at) => (at === 0 ? { ...step, id: "s_zero" } : step)),
  });
  expect([...failed.failures.keys()]).toEqual(["s_zero", "s_mount"]);
  expect(failed.repair).toBeUndefined();
});

test("a missing face with no preceding bodies cannot offer repair", async () => {
  const failed = await buildFailed({ ...brokenDesign, steps: [mounted(), tube()] });
  expect(failed.failures.get("s_mount")).toEqual({ reason: "missing", field: "input.fixings.0.on" });
  expect(failed.repair).toBeUndefined();
});

test("a missing body input is not repairable even when the preceding model has flat faces", async () => {
  const cut = cutting("s_miss", "s_line", "s_plate/2");
  const failed = await buildFailed({ ...slotted, steps: [...slotted.steps, cut] });
  expect(failed.failures.get(cut.id)).toEqual({ reason: "missing", field: "input.cut" });
  expect(failed.repair).toBeUndefined();
});

test("faces without an eligible flat replacement do not offer repair", async () => {
  class CurvedEngine extends OtherEngine {
    override draw(body: Body, tolerance: number) {
      const drawing = super.draw(body, tolerance);
      return { ...drawing, forms: drawing.forms.map((): FaceForm => ({ kind: "curved" })) };
    }
  }
  const failed = await buildFailed(brokenDesign, new CurvedEngine());
  expect(failed.failures.get("s_mount")).toEqual({ reason: "missing", field: "input.fixings.1.on" });
  expect(failed.repair).toBeUndefined();
});

test("two equal face references still identify the actual nested leaf when the step uses it", async () => {
  const gone = { kind: "face", face: "s_tube/side/gone" };
  const failed = await buildFailed({ ...brokenDesign, steps: [tube(), mounted({ ...gone }, gone)] });
  expect(failed.repair?.target).toEqual(repairTarget);
});
