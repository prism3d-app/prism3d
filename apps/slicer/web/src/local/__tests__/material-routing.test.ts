import { expect, test } from "bun:test";
import { profileFixtures } from "../../settings/__tests__/profile-fixture";
import { commandText, readBlock } from "../../toolpath/block";
import { Motion, type Segment } from "../../toolpath/motion";
import { materialHost, pyramids } from "./material-fixture";

profileFixtures();

const plate = "plate1";
const swapped = { materials: [1, 0], layerHeights: [] };

function deposit(motion: Motion, code: string) {
  const block = readBlock(code);
  if (typeof block === "string") throw new Error(block);
  const move = motion.accept(block);
  if (typeof move === "string") throw new Error(move);
  return move && !("kind" in move) ? move : undefined;
}

// The preview's generic block reader deliberately excludes T commands.
// Keep the active tool alongside actual deposits, not comments or travels.
async function deposits(file: Blob) {
  const motion = new Motion();
  let tool: number | undefined;
  const paths: { tool: number | undefined; segment: Segment }[] = [];
  for (const line of (await file.text()).split("\n")) {
    const code = commandText(line);
    if (!code) continue;
    if (code === "T0" || code === "T1") {
      tool = Number(code[1]);
      continue;
    }
    const segment = deposit(motion, code);
    if (segment) paths.push({ tool, segment });
  }
  return paths;
}

type WallTools = readonly [unpainted: number, firstColor: number, secondColor: number];

async function checkWalls(file: Blob, left: WallTools, right: WallTools) {
  const a = [10, 12, 0.2] as const;
  const b = [18, 12, 0.2] as const;
  const c = [10, 18, 0.2] as const;
  const d = [40, 32, 0.2] as const;
  const e = [48, 32, 0.2] as const;
  const f = [40, 38, 0.2] as const;
  expect(await deposits(file)).toEqual([
    { tool: left[0], segment: [a, b] },
    { tool: left[1], segment: [b, c] },
    { tool: left[2], segment: [c, a] },
    { tool: right[0], segment: [d, e] },
    { tool: right[1], segment: [e, f] },
    { tool: right[2], segment: [f, d] },
  ]);
}

// Exercise both a bare Core file and an imported object-wide material.
async function openPair(importedExtruder?: 1 | 2) {
  const host = await materialHost(await pyramids(importedExtruder));
  host.model.plans.select(plate, host.selection);
  host.model.plans.edit(plate, { materials: [0, 1], layerHeights: [] });
  return host;
}

async function reopen({ model }: Awaited<ReturnType<typeof materialHost>>) {
  const written = await model.writeEditable();
  if (written.status !== "ready") throw new Error(JSON.stringify(written));
  return materialHost(written.file);
}

test("rerouting the imported second extruder and both face colors changes the tools at the same positions", async () => {
  const { model, native, slice } = await openPair(2);
  const before = await slice();
  expect(before.result.recipe.selection).toEqual(native);
  await checkWalls(before.file, [1, 0, 1], [1, 0, 1]);
  model.plans.edit(plate, swapped);
  expect(before.current()).toBe(false);
  const after = await slice();
  expect(after.result.recipe.plateSha256).not.toBe(before.result.recipe.plateSha256);
  expect(after.result.recipe.selection).toEqual(native);
  await checkWalls(after.file, [0, 1, 0], [0, 1, 0]);
});

test("two distinct pinned filaments can share a single tool without dropping either color's paths", async () => {
  const { model, slice } = await openPair();
  model.plans.edit(plate, { materials: [0, 0], layerHeights: [] });
  const shared = await slice();
  expect(shared.result.recipe.selection.profiles.filaments.map(({ id }) => id)).toEqual(["PLA", "PETG"]);
  await checkWalls(shared.file, [0, 0, 0], [0, 0, 0]);
});

test("one assignment replaces only the right occurrence's imported default and one undo restores it", async () => {
  const host = await openPair(2);
  const { model, left, right, slice } = host;
  const before = await slice();
  expect(model.command({ type: "assign-filament", plate, ref: right, slot: 0 })).toBe(true);
  expect(before.current()).toBe(false);
  const changed = await slice();
  await checkWalls(changed.file, [1, 0, 1], [0, 0, 1]);
  expect(model.plans.assigned(plate, left)).toBeUndefined();
  expect(model.plans.assigned(plate, right)).toBe(0);
  const saved = await reopen(host);
  expect(saved.model.plans.assigned(plate, saved.left)).toBe(1);
  expect(saved.model.plans.assigned(plate, saved.right)).toBe(0);
  await checkWalls((await saved.slice()).file, [1, 0, 1], [0, 0, 1]);
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.plans.assigned(plate, right)).toBeUndefined();
  expect((await slice()).result).toEqual(before.result);
});

test("editable 3MF restores the exact pin, occurrence override, painted paths and reversed routes", async () => {
  const host = await openPair();
  expect(host.model.command({ type: "assign-filament", plate, ref: host.right, slot: 1 })).toBe(true);
  host.model.plans.edit(plate, swapped);
  const saved = await host.slice();
  await checkWalls(saved.file, [1, 1, 0], [0, 1, 0]);
  const { model, left, right, jobs, slice } = await reopen(host);
  expect(jobs.state(plate)).toEqual({ status: "idle" });
  expect(model.plans.read(plate)).toMatchObject({ selection: host.selection, edits: swapped });
  expect(model.plans.assigned(plate, left)).toBeUndefined();
  expect(model.plans.assigned(plate, right)).toBe(1);
  const restored = await slice();
  expect(restored.result).toEqual(saved.result);
  await checkWalls(restored.file, [1, 1, 0], [0, 1, 0]);
});

test("a missing saved build or grant refuses instead of substituting another qualified two-slot build", async () => {
  const host = await openPair();
  host.model.plans.edit(plate, swapped);
  const saved = await host.slice();
  const reopened = await reopen(host);
  const { model, start, jobs, slice } = reopened;
  reopened.withdrawBuild();
  await start();
  expect(jobs.state(plate)).toMatchObject({ status: "refused", reason: "build", source: "saved" });
  reopened.restoreBuild();
  reopened.withdrawGrant();
  await start();
  expect(jobs.state(plate)).toEqual({ status: "refused", reason: "unavailable" });
  expect(model.plans.read(plate)).toMatchObject({ selection: host.selection, edits: swapped });
  reopened.restoreGrant();
  expect((await slice()).result).toEqual(saved.result);
});
