import { expect, test } from "@playwright/test";

test("reattaching to an open model can preview its local slice until sign-out, without uploading", async ({ page }) => {
  await page.goto("/.isolated-ready");
  const unexpected: string[] = [];
  page.context().on("request", (request) => {
    if (request.method() !== "GET" || !["script", "worker"].includes(request.resourceType()))
      unexpected.push(request.url());
  });
  const result = await page.evaluate(async () => {
    const path = "/slicer/local-jobs.ts";
    const { localJobsFor, twoPlates, textEntry, LocalPreview, BrowserRuntime }: typeof import("./local-jobs") =
      await import(path);
    const runtime = new BrowserRuntime({ installed: [] });
    runtime.setSession({ epoch: 1, access: { role: "user", profile: "fixture", version: 1, printer_ids: [] } });
    const model = await twoPlates();
    runtime.openWork.hold(model);
    const { entry, options } = await textEntry();
    const job = { ...options, lifetime: runtime.sessionSignal };
    model.plans.select(1, entry.selection);
    model.plans.select(2, entry.selection);
    const jobs = localJobsFor(model);
    const changes: string[] = [];
    const detach = jobs.subscribe(() => changes.push(jobs.state(1).status));
    const pending = jobs.start(1, entry, job);
    detach();
    await pending;
    const attached = localJobsFor(model);
    const complete = attached.completed(1);
    if (!complete) throw new Error(attached.state(1).status);
    const preview = new LocalPreview(model.plans, () => {});
    await preview.open(1, complete);
    await attached.start(2, entry, { ...job, availability: () => undefined });
    const refused = attached.state(2);
    await attached.start(2, entry, job);
    const retry = attached.state(2);
    model.plans.edit(2, { materials: [0], layerHeights: [] });
    const edited = attached.state(2);
    const drawn = preview.result(1);
    if (drawn?.status !== "toolpath") throw new Error(drawn?.status);
    const edge = Array.from(drawn.path.lines[0]?.points ?? []);
    runtime.setSession(null);
    // Loss of session must invalidate results even before the host closes open work.
    const state = jobs.state(1);
    const view = preview.result(1);
    runtime.openWork.close(model);
    return { changes, edge, refused, retry, edited, state, view };
  });
  expect(result).toEqual({
    changes: ["running"],
    edge: [1, 2, 3, 10, 2, 3],
    refused: { status: "refused", reason: "unavailable" },
    retry: { status: "complete" },
    edited: { status: "idle" },
    state: { status: "idle" },
    view: undefined,
  });
  await expect.poll(() => page.workers().length).toBe(0);
  expect(unexpected).toEqual([]);
});
