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
    const { localJobsFor, twoPlates, textEntry, LocalPreview, testHost }: typeof import("./local-jobs") = await import(
      path
    );
    const model = await twoPlates();
    const [first, second] = model.plates;
    if (!first || !second) throw new Error("Expected two editor plates");
    const { entry, options } = await textEntry();
    const choices = testHost(model, options);
    const { runtime } = choices;
    model.plans.select(first.id, entry.selection);
    model.plans.select(second.id, entry.selection);
    const jobs = localJobsFor(model);
    const changes: string[] = [];
    const detach = jobs.subscribe(() => changes.push(jobs.state(first.id).status));
    const pending = jobs.start(first.id, choices);
    detach();
    await pending;
    if (!model.command({ type: "reorder-plate", plate: first.id, index: 1 })) throw new Error("Expected a reorder");
    const attached = localJobsFor(model);
    const complete = attached.completed(first.id);
    if (!complete) throw new Error(attached.state(first.id).status);
    const preview = new LocalPreview(model.plans, () => {});
    await preview.open(first.id, complete);
    await attached.start(second.id, { status: "unavailable" });
    const refused = attached.state(second.id);
    await attached.start(second.id, choices);
    const retry = attached.state(second.id);
    model.plans.edit(second.id, { materials: [0], layerHeights: [] });
    const edited = attached.state(second.id);
    const drawn = preview.result(first.id);
    if (drawn?.status !== "toolpath") throw new Error(drawn?.status);
    const edge = Array.from(drawn.path.lines[0]?.points ?? []);
    runtime.setSession(null);
    // Loss of session must invalidate results even before the host closes open work.
    const state = jobs.state(first.id);
    const view = preview.result(first.id);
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
