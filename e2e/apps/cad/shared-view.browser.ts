import { resolve } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { bodyId, type Transform } from "../../../shared/web/src/viewport";
import type { ViewportView } from "../../../shared/web/src/viewport/surface";

const surface = (page: Page) => page.locator("viewport-view");
const canvas = (page: Page) => surface(page).locator("canvas");

async function open(page: Page) {
  await page.route("**/api/session/permissions", (route) => route.fulfill({ json: { role: "guest" } }));
  await page.goto("/workspace/cad");
  await page.getByRole("button", { name: "Blank design" }).waitFor();
  await page.evaluate(async () => {
    const { runtimeFor } = await import("@prism3d/shared/runtime");
    const view = await runtimeFor(document).place("host", "viewport-view");
    const frame = document.createElement("div");
    frame.style.cssText = "position:fixed;inset:64px 16px 32px";
    frame.append(view);
    document.querySelector("main")?.replaceChildren(frame);
  });
  await expect(canvas(page)).toBeVisible();
  await expect(surface(page).getByRole("status")).toHaveCount(0);
}

const placed: Transform = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [20, 0, 0],
];

test("the published canvas keeps its framing through show, hide, highlight and replacement", async ({ page }) => {
  await open(page);
  const empty = await canvas(page).screenshot();
  await surface(page).evaluate(
    (view: ViewportView, { left, right, placed }) => {
      const geometry = {
        points: new Float32Array([0, 0, 0, 12, 0, 0, 0, 18, 0, 0, 0, 9]),
        triangles: new Uint32Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3]),
      };
      view.insets = { left: 180, right: 36, bottom: 48 };
      view.bodies = [
        { id: left, geometry },
        { id: right, geometry, transform: placed },
      ];
    },
    { left: bodyId("left"), right: bodyId("right"), placed },
  );
  await surface(page).getByRole("button", { name: "Fit" }).click();
  await expect.poll(async () => (await canvas(page).screenshot()).equals(empty)).toBe(false);
  const initial = await canvas(page).screenshot();
  await canvas(page).press("ArrowRight");
  const turned = await canvas(page).screenshot();
  expect(turned.equals(initial)).toBe(false);
  await surface(page).evaluate((view: ViewportView) => {
    view.bodies = view.bodies.map((body, i) => ({ ...body, visible: i === 1, highlighted: i === 1 }));
  });
  const marked = await canvas(page).screenshot();
  expect(marked.equals(turned)).toBe(false);
  await surface(page).evaluate((view: ViewportView) => {
    view.bodies = view.bodies.map((body) => ({ ...body, visible: true, highlighted: false }));
  });
  expect((await canvas(page).screenshot()).equals(turned)).toBe(true);
  await canvas(page).press("v");
  await expect(surface(page).getByRole("group", { name: "Standard views" })).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect(surface(page).getByRole("group", { name: "Standard views" })).toHaveCount(0);
  await expect(surface(page).getByRole("button", { name: "Views", exact: true })).toBeFocused();
});

test("a large mesh stays in the view and responds during a blocked producer", async ({ page, browser }, info) => {
  await open(page);
  const workerUrl = encodeURI(`/@fs${resolve(import.meta.dirname, "viewport-mesh.worker.ts")}`);
  const summary = await surface(page).evaluate(
    async (view: ViewportView, { workerUrl, id }) => {
      const worker = new Worker(workerUrl, { type: "module" });
      const next = () =>
        new Promise((done, fail) => {
          worker.addEventListener("message", (event) => done(event.data), { once: true });
          worker.addEventListener("error", fail, { once: true });
        });
      try {
        const received = next();
        worker.postMessage({ type: "mesh" });
        const mesh = await received;
        if (
          !(
            mesh &&
            typeof mesh === "object" &&
            "points" in mesh &&
            mesh.points instanceof Float32Array &&
            "triangles" in mesh &&
            mesh.triangles instanceof Uint32Array &&
            "sentAt" in mesh &&
            typeof mesh.sentAt === "number"
          )
        ) {
          throw new Error("Invalid shell data");
        }
        const start = performance.now();
        const transferMs = performance.timeOrigin + start - mesh.sentAt;
        view.bodies = [{ id, geometry: { points: mesh.points, triangles: mesh.triangles } }];
        await view.updateComplete;
        view.fit();
        const frame = () => new Promise<number>((done) => requestAnimationFrame(done));
        await frame();
        await frame();
        const sceneToFrameMs = performance.now() - start;
        const canvas = view.querySelector("canvas");
        if (!canvas) throw new Error("Missing canvas");
        const building = next();
        worker.postMessage({ type: "build" });
        if ((await building) !== "building") throw new Error("The producer did not begin");
        let done = false;
        const finished = next().then(() => {
          done = true;
        });
        const frames: number[] = [await frame()];
        for (let i = 0; i < 32 && !done; i++) {
          canvas.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
          frames.push(await frame());
        }
        const beforeProducerFinished = !done;
        await finished;
        const gaps = frames.slice(1).map((now, i) => now - (frames[i] ?? now));
        return { transferMs, sceneToFrameMs, beforeProducerFinished, gaps, triangles: mesh.triangles.length / 3 };
      } finally {
        worker.terminate();
      }
    },
    { workerUrl, id: bodyId("shell") },
  );
  expect(summary.triangles).toBe(393_216);
  expect(summary.gaps.length).toBeGreaterThan(8);
  const rendered = await canvas(page).screenshot();
  await canvas(page).press("ArrowUp");
  expect((await canvas(page).screenshot()).equals(rendered)).toBe(false);
  const result = { ...summary, chromium: browser.version() };
  console.log(JSON.stringify(result));
  await info.attach("viewport-draw-timings", { body: JSON.stringify(result), contentType: "application/json" });
});
