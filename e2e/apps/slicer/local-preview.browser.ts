import { expect, test } from "@playwright/test";
import type { EditorPlateId } from "../../../apps/slicer/web/src/open/editor-document";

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
      visible = preview.result("plate1")?.status;
    });
    const first = await slice("plate1");
    const second = await slice("plate2");
    const edge = (plate: EditorPlateId) => {
      const result = preview.result(plate);
      if (result?.status !== "toolpath") throw new Error(result?.status);
      return result.path.lines.map(({ points, purpose }) => ({ points: Array.from(points), purpose }));
    };
    await preview.open("plate2", second.complete);
    const two = edge("plate2");
    await preview.open("plate1", first.complete);
    const one = edge("plate1");
    second.session.abort();
    const siblingLost = edge("plate1");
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
