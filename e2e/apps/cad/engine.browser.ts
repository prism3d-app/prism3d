import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type * as Open from "../../../apps/cad/web/src/open/open-design";

const served = (file: string) => encodeURI(`/@fs${resolve(import.meta.dirname, file)}`);

test("the real engine builds a part in a worker, and changes it", async ({ page }) => {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
  await page.goto("/workspace/cad");
  const built = await page.evaluate(
    async ({ handle, worker }) => {
      const { OpenDesign }: typeof Open = await import(handle);
      const design = new OpenDesign(
        "Block",
        { units: "mm", parameters: [], steps: [], bodies: [] },
        undefined,
        () => new Worker(worker, { type: "module" }),
      );
      const settled = () =>
        new Promise<typeof design.shown>((done) => {
          const look = () => {
            if (design.shown.isBuilding) return;
            stop();
            done(design.shown);
          };
          const stop = design.subscribe(look);
          look();
        });
      await settled();
      const answer = await design.run({ type: "step.add", step: "block", name: "Block", input: { size: "20 mm" } });
      const { view, failures, stopped } = await settled();
      design.close();
      return { answer, bodies: view?.bodies.length, failures: failures.size, stopped };
    },
    { handle: served("../../../apps/cad/web/src/open/open-design.ts"), worker: served("part.worker.ts") },
  );
  expect(built).toMatchObject({ answer: { ok: true }, bodies: 1, failures: 0 });
  expect(built.stopped).toBeUndefined();
});
