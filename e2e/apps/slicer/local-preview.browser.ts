import { expect, test } from "@playwright/test";

test("the local SDK worker's two plate results preview separately without an API or file request", async ({ page }) => {
  await page.goto("/.isolated-ready");
  const unexpected: string[] = [];
  page.context().on("request", (request) => {
    if (request.method() !== "GET" || !["script", "worker"].includes(request.resourceType()))
      unexpected.push(request.url());
  });
  const result = await page.evaluate(async () => {
    const path = "/slicer/local-preview.ts";
    const { previewFixture }: typeof import("./local-preview") = await import(path);
    let visible: string | undefined;
    const { plans, preview, slice } = previewFixture(() => {
      visible = preview.result(1)?.status;
    });
    const first = await slice(1);
    const second = await slice(2);
    const edge = (plate: number) => {
      const result = preview.result(plate);
      if (result?.status !== "toolpath") throw new Error(result?.status);
      return result.path.lines.map(({ points, purpose }) => ({ points: Array.from(points), purpose }));
    };
    await preview.open(2, second.complete);
    const two = edge(2);
    await preview.open(1, first.complete);
    const one = edge(1);
    second.session.abort();
    const siblingLost = edge(1);
    const shown = visible;
    first.session.abort();
    const closed = visible === undefined;
    plans.close();
    return { one, two, siblingLost, shown, closed };
  });
  const first = [{ points: [1, 2, 3, 10, 2, 3], purpose: "outer" }];
  expect(result).toEqual({
    one: first,
    two: [{ points: [1, 2, 3, 20, 2, 3], purpose: "outer" }],
    siblingLost: first,
    shown: "toolpath",
    closed: true,
  });
  await expect.poll(() => page.workers().length).toBe(0);
  expect(unexpected).toEqual([]);
});
