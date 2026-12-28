import { expect, test } from "@playwright/test";
import type * as Open from "../../../apps/cad/web/src/open/open-design";
import type * as Detailed from "./detailed";
import { type Block, changeInEditor } from "./in-editor";
import { memoryUsed } from "./memory";
import { files, served, signIn } from "./unsaved";

/** Written down in docs/development/cad-design-v1.md. Change both together. */
const budget = { everyStep: 5_000, lastStep: 1_000, memory: 256 };

test("a detailed part rebuilds within the time and memory that CAD allows itself", async ({ page }) => {
  await signIn(page, "maker");
  const took = await page.evaluate(
    async ({ handle, worker, part }) => {
      const { detailed }: typeof Detailed = await import(part);
      const { OpenDesign }: typeof Open = await import(handle);
      const design = new OpenDesign("Plate", detailed, {}, () => new Worker(worker, { type: "module" }));
      const built = () =>
        new Promise<void>((done) => {
          const look = () => {
            if (design.shown.isBuilding) return;
            stop();
            done();
          };
          const stop = design.subscribe(look);
          look();
        });
      const change = async (parameter: string, value: string) => {
        const since = performance.now();
        const answer = await design.run({ type: "parameter.change", parameter, value });
        if (!answer?.ok) throw new Error(`Refused: ${JSON.stringify(answer)}`);
        await built();
        const { view, state, failures, stopped } = design.shown;
        if (view?.number !== state.number) throw new Error(`Not built: ${stopped ?? [...failures.keys()].join(", ")}`);
        return performance.now() - since;
      };
      await design.opened;
      await built();
      const everyStep: number[] = [];
      const lastStep: number[] = [];
      for (const size of [7, 8, 9]) {
        everyStep.push(await change("p_thick", `${size} mm`));
        lastStep.push(await change("p_rounding", `0.${size} mm`));
      }
      // The quickest of three says how fast CAD is. The others say how busy this computer was.
      return { everyStep: Math.min(...everyStep), lastStep: Math.min(...lastStep) };
    },
    { ...files, part: served("detailed.ts") },
  );
  const used = { ...took, memory: await memoryUsed(page) };
  test.info().annotations.push({ type: "used", description: JSON.stringify(used) });
  expect(used.everyStep).toBeLessThan(budget.everyStep);
  expect(used.lastStep).toBeLessThan(budget.lastStep);
  expect(used.memory).toBeLessThanOrEqual(budget.memory);
});

test("the page answers while one calculation keeps the engine busy", async ({ page }) => {
  const slow = [1, 2, 3, 4, 5, 6].map((at): Block => ({ name: `Block ${at}`, type: "slow", size: "size" }));
  await changeInEditor(page, slow, "30 mm", false);
  await expect(page.getByLabel("Update", { exact: true })).toBeVisible();
  const longest = await page.evaluate(async () => {
    let longest = 0;
    const until = performance.now() + 1_000;
    for (let last = performance.now(); last < until; ) {
      await new Promise((done) => setTimeout(done));
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }
    return longest;
  });
  await expect(page.getByLabel("Update", { exact: true })).toBeVisible();
  // Each calculation takes 500 ms. A page that had to wait for one would be still for that long.
  expect(longest).toBeLessThan(250);
});
