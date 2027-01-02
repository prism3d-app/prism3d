import { expect, test } from "bun:test";
import { mesh, plateProject } from "../../open/__tests__/plate-project";
import { useGeneric } from "../../profiles/__tests__/generic";
import type { ProfileOffer } from "../../profiles/offers";
import { compareProfile } from "../translation";
import { profileFixtures, setup } from "./profile-fixture";

profileFixtures();

type Host = Awaited<ReturnType<typeof setup>>;

function offer({ selection, engine }: Host["standard"]): ProfileOffer {
  return {
    selection,
    native: engine.selection,
    rules: engine.settings,
    modelId: "fixture",
    materials: [0],
    fields: [
      { scope: "process", key: "walls", meaning: "wall-loops", role: "shell", unit: "count", local: true },
      { scope: "process", key: "layers", meaning: "layer-height", role: "regular", unit: "mm" },
    ],
  };
}

function first({ model, standard }: Host) {
  const target = offer(standard);
  const review = compareProfile(model, "plate1", undefined, target);
  if (review?.kind !== "translate") throw new Error("Expected a new profile");
  const request = { mode: "restore", selection: target.selection, translated: review.translated } as const;
  return { ...review, request };
}

test("an invalid draft replaces all file aliases at its scope without falling back or losing the originals", async () => {
  const file = await plateProject(mesh(7, ""), "", {
    "Metadata/project_settings.config": JSON.stringify({ wall_loops: "2", perimeters: "3", layer_height: "0.12" }),
  });
  const host = await setup(file);
  useGeneric(host.model);
  const { plans } = host;
  expect(plans.changeDraft("plate1", "global", "walls", 5)).toBe("changed");
  expect(plans.changeDraft("plate1", "plate", "walls", 4)).toBe("changed");
  const review = first(host);
  expect(review.translated.global).toEqual({});
  expect(review.translated.plate).toEqual({ walls: 4 });
  expect(review.comparisons).toMatchObject([
    { source: "draft", scope: "global", original: 5, outcome: "invalid" },
    { source: "draft", scope: "plate", original: 4, outcome: "mapped" },
    { source: "file", key: "layer_height", outcome: "unsupported" },
  ]);
  expect(review.file?.rows.map(({ original }) => original)).toEqual(["2", "3", "0.12"]);
});

test("a shared destination retains Global, reports unsupported drafts and applies only the plate exception", async () => {
  const host = await setup();
  const { plans, apply, standard } = host;
  useGeneric(host.model);
  expect(plans.select("plate2", standard.selection)).toBe(true);
  expect(plans.stageProcess({ plate: "plate2", target: standard, scope: "global", key: "walls", value: 2 })?.()).toBe(
    true,
  );
  expect(plans.changeDraft("plate1", "global", "walls", 3)).toBe("changed");
  expect(plans.changeDraft("plate1", "global", "density", 35)).toBe("changed");
  expect(plans.changeDraft("plate1", "plate", "walls", 4)).toBe("changed");
  const sibling = plans.untilEdited("plate2");
  const review = first(host);
  expect(review.comparisons).toHaveLength(3);
  expect(review.comparisons).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source: "draft", key: "walls", original: 3, outcome: "existing", existing: 2 }),
      expect.objectContaining({ source: "draft", key: "density", original: 35, outcome: "unsupported" }),
      expect.objectContaining({ source: "draft", key: "walls", original: 4, outcome: "mapped" }),
    ]),
  );
  expect(review.translated.global).toEqual({});
  expect(review.translated.plate).toEqual({ walls: 4 });
  expect(await apply(review.request)).toEqual({ status: "changed" });
  expect(plans.process("plate1")).toEqual({ global: { walls: 2 }, plate: { walls: 4 } });
  expect(plans.process("plate2")).toEqual({ global: { walls: 2 }, plate: {} });
  expect(sibling?.aborted).toBe(false);
  expect(plans.draft("plate1")).toEqual({ global: { walls: 3, density: 35 }, plate: { walls: 4 } });
});

test("cancelling SDK verification leaves the draft, selection and history untouched", async () => {
  const host = await setup();
  const { plans, standard, apply, model, cancel } = host;
  useGeneric(model);
  expect(plans.changeDraft("plate1", "plate", "walls", 3)).toBe("changed");
  const stamp = model.editStamp;
  const review = first(host);
  expect(review.translated.plate).toEqual({ walls: 3 });
  const gate = standard.pause();
  const pending = apply(review.request);
  await gate.started;
  expect(plans.read("plate1")?.selection).toBeNull();
  cancel.abort();
  gate.resume();
  expect(await pending).toEqual({ status: "refused", reason: "cancelled" });
  expect(model.editStamp).toBe(stamp);
  expect(plans.read("plate1")?.selection).toBeNull();
  expect(plans.draft("plate1")?.plate).toEqual({ walls: 3 });
});

test("a rejected native dependency publishes neither scope; a corrected draft can be accepted", async () => {
  const host = await setup();
  const { standard, model, plans, apply } = host;
  useGeneric(model);
  standard.engine = {
    ...standard.engine,
    settings: [
      ...standard.engine.settings,
      {
        scope: "process",
        key: "layers",
        type: "number",
        unit: "mm",
        min: 0.1,
        max: 0.3,
        requires: { key: "supports", equals: true },
      },
    ],
  };
  expect(plans.changeDraft("plate1", "global", "height", 0.2)).toBe("changed");
  expect(plans.changeDraft("plate1", "plate", "walls", 4)).toBe("changed");
  const stamp = model.editStamp;
  const review = first(host);
  expect(review.translated).toMatchObject({ global: { layers: 0.2 }, plate: { walls: 4 } });
  expect(await apply(review.request)).toEqual({ status: "refused", reason: "settings" });
  expect(model.editStamp).toBe(stamp);
  expect(plans.read("plate1")?.selection).toBeNull();
  expect(plans.draft("plate1")).toEqual({ global: { height: 0.2 }, plate: { walls: 4 } });
  expect(plans.changeDraft("plate1", "global", "height", null)).toBe("changed");
  expect(await apply(first(host).request)).toEqual({ status: "changed" });
  expect(plans.process("plate1")).toEqual({ global: {}, plate: { walls: 4 } });
});

test("switches and exact restores use edited native settings, not the retained draft", async () => {
  const host = await setup();
  const { model, plans, standard, other, apply } = host;
  useGeneric(model);
  expect(plans.changeDraft("plate1", "global", "walls", 3)).toBe("changed");
  expect(await apply(first(host).request)).toEqual({ status: "changed" });
  expect(plans.stageProcess({ plate: "plate1", target: standard, scope: "global", key: "walls", value: 4 })?.()).toBe(
    true,
  );
  expect(compareProfile(model, "plate1", offer(standard), offer(other))).toMatchObject({
    kind: "translate",
    comparisons: [{ source: "native", original: 4, outcome: "mapped" }],
  });
  expect(plans.select("plate1", other.selection)).toBe(true);
  expect(compareProfile(model, "plate1", offer(other), offer(standard))).toMatchObject({
    kind: "restore",
    original: [{ source: "native", original: 4 }],
  });
});
