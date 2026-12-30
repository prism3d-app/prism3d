import { expect, type Page } from "@playwright/test";
import type * as Proof from "../apps/cad/web/src/operations/__tests__/installed-driver";
import { cadDriver, serveCadFixture } from "./fixtures/cad-operation";

type Work = Parameters<ReturnType<typeof Proof.driver>["run"]>[0];

export async function verifyInstalledCadOperation(page: Page) {
  const fixture = await serveCadFixture(page);
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).click();
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
  const before = await page.evaluate(
    async ({ path, proof }) => {
      const { attach, driver }: typeof Proof = await import(path);
      attach(proof);
      return driver().design();
    },
    { path: cadDriver, proof: fixture.proof },
  );
  expect(fixture.reads).toEqual([]);

  const run = (work: Work, source?: readonly number[]) =>
    page.evaluate(
      async ({ path, work, source }) => {
        const { driver }: typeof Proof = await import(path);
        return driver().run(work, source);
      },
      { path: cadDriver, work, source },
    );
  const current = {
    status: "complete",
    number: before.number,
    outputs: [{ id: "named-output", bytes: 3, sha256: fixture.pointDigest }],
  };
  expect(await run("echo", [4, 6, 8, 10])).toEqual({ status: "refused", reason: "limit" });
  expect(fixture.reads).toEqual([]);
  expect(await run("echo")).toEqual(current);
  expect(await run("short")).toEqual({ status: "refused", reason: "limit" });
  expect(await run("growth")).toEqual({ status: "refused", reason: "limit" });
  const firstReads = [fixture.paths.echo, fixture.paths.short, fixture.paths.growth];
  expect(fixture.reads).toEqual(firstReads);

  function awaitWorker() {
    return page.waitForEvent("worker", (worker) => worker.url().includes("cad.worker"));
  }
  const cancelWorker = awaitWorker();
  const pending = run("spin");
  const cancelledWorker = await cancelWorker;
  await page.evaluate(async (path) => {
    const { driver }: typeof Proof = await import(path);
    driver().cancel();
  }, cadDriver);
  expect(await pending).toEqual({ status: "refused", reason: "cancelled" });
  await expect.poll(() => page.workers().includes(cancelledWorker)).toBe(false);

  const withdrawWorker = awaitWorker();
  const revoked = run("spin");
  const withdrawnWorker = await withdrawWorker;
  const refreshed = await page.evaluate(
    async ({ path, next }) => {
      const { driver }: typeof Proof = await import(path);
      return driver().withdraw(next);
    },
    { path: cadDriver, next: fixture.withdraw("spin") },
  );
  expect(refreshed).toBeNull();
  expect(await revoked).toEqual({ status: "refused", reason: "withdrawn" });
  await expect.poll(() => page.workers().includes(withdrawnWorker)).toBe(false);
  expect(await run("spin")).toEqual({ status: "refused", reason: "withdrawn" });
  expect(fixture.reads).toEqual([...firstReads, fixture.paths.spin, fixture.paths.spin]);

  // Recovery explicitly selects the still approved build; no replacement is requested after refusal.
  expect(await run("echo")).toEqual(current);
  const after = await page.evaluate(async (path) => {
    const { driver }: typeof Proof = await import(path);
    return driver().design();
  }, cadDriver);
  expect(after).toEqual(before);
  await expect(page.getByRole("region", { name: "Design", exact: true })).toHaveAttribute("aria-busy", "false");
}
