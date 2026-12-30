import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import type { CadEditor } from "../../../apps/cad/web/src/elements/editor/editor";
import { signedFixture } from "../../../apps/cad/web/src/operations/__tests__/fixture";
import type * as Point from "../../../apps/cad/web/src/operations/__tests__/point";
import type * as Operation from "../../../apps/cad/web/src/operations/open-operation";
import { userSession } from "../session";

const served = (file: string) => encodeURI(`/@fs${resolve(import.meta.dirname, file)}`);

async function openFixture(page: Page, fixture: ReturnType<typeof signedFixture>) {
  const path = `/fixture/${fixture.selection.sha256}.bin`;
  await userSession(page);
  await page.route(`**${path}`, (route) => route.fulfill({ body: fixture.bytes }));
  await page.goto("/workspace/cad");
  return {
    pointModule: served("../../../apps/cad/web/src/operations/__tests__/point.ts"),
    selection: fixture.selection,
    catalog: fixture.catalog,
    publicKey: fixture.publicKey,
    json: fixture.json,
    source: fixture.source,
  };
}

test("a browser runs only the selected, qualified CAD fixture and returns its named output @chromium", async ({
  page,
}) => {
  const fixture = signedFixture();
  const input = await openFixture(page, fixture);
  const result = await page.evaluate(async ({ pointModule, selection, catalog, publicKey, json, source }) => {
    const { openFixtureOperation }: typeof Point = await import(pointModule);
    const bind = openFixtureOperation(selection, catalog, publicKey);
    const current = new AbortController();
    const runner = bind(current.signal);
    const input = [new Blob([Uint8Array.from(source)])];
    const output = await runner.evaluate(json, input);
    current.abort();
    const stale = await runner.evaluate(json, input);
    if (!output.ok) throw new Error(`Fixture refused: ${output.reason}`);
    const names = output.outputs.map(({ id }) => id);
    const [point] = output.outputs;
    if (!point) throw new Error("No fixture output");
    return { names, bytes: Array.from(new Uint8Array(await point.data.arrayBuffer())), stale };
  }, input);
  expect(result).toEqual({ names: ["named-output"], bytes: fixture.source, stale: { ok: false, reason: "stale" } });
});

test("a verified withdrawal stops an active CAD worker without returning its bytes @chromium", async ({ page }) => {
  const fixture = signedFixture("spin");
  const input = await openFixture(page, fixture);
  const worker = page.waitForEvent("worker", (worker) => worker.url().includes("cad.worker"));
  const result = page.evaluate(async ({ pointModule, selection, catalog, publicKey, json, source }) => {
    const { openFixtureOperation }: typeof Point = await import(pointModule);
    const bind = openFixtureOperation(selection, catalog, publicKey);
    return bind(new AbortController().signal).evaluate(json, [new Blob([Uint8Array.from(source)])]);
  }, input);
  await worker;
  const refusal = await page.evaluate(
    async ({ pointModule, publicKey, withdrawal }) => {
      const { refreshCatalog }: typeof Point = await import(pointModule);
      return refreshCatalog(publicKey, withdrawal, new AbortController().signal);
    },
    { pointModule: input.pointModule, publicKey: input.publicKey, withdrawal: fixture.withdrawal },
  );
  expect(refusal).toBeNull();
  expect(await result).toEqual({ ok: false, reason: "withdrawn" });
});

test("fixture output belongs to the open design revision and disappears after editing or access loss @chromium", async ({
  page,
}) => {
  const fixture = signedFixture();
  const input = await openFixture(page, fixture);
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  const result = await page.evaluate(
    async ({ pointModule, operationModule, selection, catalog, publicKey, json, source }) => {
      const shared = "@prism3d/shared/runtime";
      const { runtimeFor }: typeof import("../../../shared/web/src/runtime") = await import(shared);
      const { openFixtureOperation }: typeof Point = await import(pointModule);
      const { openOperationFor }: typeof Operation = await import(operationModule);
      const design = document.querySelector<CadEditor>("cad-editor")?.design;
      if (!design) throw new Error("No open design");
      const runtime = runtimeFor(document);
      const lifetime = new AbortController();
      const purpose = new AbortController().signal;
      const operations = openOperationFor(design);
      const bind = openFixtureOperation(selection, catalog, publicKey, lifetime.signal);
      const run = () =>
        operations.start(runtime, purpose, () => ({ lifetime: lifetime.signal, bind }), json, [
          new Blob([Uint8Array.from(source)]),
        ]);
      await run();
      const before = operations.state;
      if (before.status !== "complete") throw new Error(`Unexpected operation status: ${before.status}`);
      const edited = design.run({ type: "parameter.add", name: "wall", kind: "length", value: "2 mm" });
      const pending = operations.state;
      const saved = await edited;
      if (!saved?.ok) throw new Error("The design edit failed");
      await new Promise<void>((resolve) => {
        const settle = () => {
          if (design.shown.view?.number !== design.shown.state.number) return;
          stop();
          resolve();
        };
        const stop = design.subscribe(settle);
        settle();
      });
      await run();
      const after = operations.state;
      if (after.status !== "complete") throw new Error(`Unexpected retry status: ${after.status}`);
      lifetime.abort();
      return {
        before: before.number,
        after: after.number,
        pending,
        withdrawn: operations.state,
        parameters: design.shown.state.design.parameters.map(({ name }) => name),
        bodies: design.shown.view?.bodies,
      };
    },
    { ...input, operationModule: served("../../../apps/cad/web/src/operations/open-operation.ts") },
  );
  expect(result).toEqual({
    before: 1,
    after: 2,
    pending: { status: "refused", reason: "stale" },
    withdrawn: { status: "refused", reason: "withdrawn" },
    parameters: ["wall"],
    bodies: [],
  });
});
