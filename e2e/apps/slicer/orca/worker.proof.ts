import { expect } from "@playwright/test";
import { checkSlice, file, link, project, slice, status, stl, test, translated } from "./fixture";

test("offline STL and translated 3MF move the real preview and download the worker bytes", async ({ page }) => {
  await file(page).setInputFiles(stl);
  await checkSlice(page, 33);
  await file(page).setInputFiles(translated(project.buffer));
  await expect(link(page)).toHaveCount(0);
  await checkSlice(page, 63);
});

test("terminate mid-slice and retry the same model without selecting it again", async ({ page }) => {
  await file(page).setInputFiles(stl);
  await expect(slice(page)).toBeEnabled();
  const stopped = page.waitForEvent("worker").then((worker) => worker.waitForEvent("close"));
  const interruptedAt = await page.evaluate(() => {
    const bar = document.querySelector("progress");
    const cancel = document.querySelector<HTMLButtonElement>("#cancel");
    const start = document.querySelector<HTMLButtonElement>("#slice");
    if (!bar || !cancel || !start) throw new Error("Missing slice controls");
    return new Promise<number>((resolve) => {
      const observer = new MutationObserver(() => {
        if (bar.value < 4) return;
        observer.disconnect();
        const value = bar.value;
        cancel.click();
        resolve(value);
      });
      observer.observe(bar, { attributes: true });
      start.click();
    });
  });
  expect(interruptedAt).toBeLessThan(80);
  await stopped;
  await expect(status(page)).toHaveText("Cancelled");
  await expect(link(page)).toHaveCount(0);
  await expect(page.locator("viewport-view")).toHaveCount(0);
  await checkSlice(page, 33);
});

test("Orca refuses a closed part outside the bed and recovers on the next plate", async ({ page }) => {
  await file(page).setInputFiles(translated(project.buffer, -60));
  await slice(page).click();
  await expect(status(page)).toHaveText("Local slice failed");
  await expect(page.getByRole("progressbar")).not.toHaveAttribute("value", "0");
  await expect(link(page)).toHaveCount(0);
  await expect(page.locator("viewport-view")).toHaveCount(0);
  await file(page).setInputFiles(stl);
  await checkSlice(page, 33);
});

test("malformed STL and a project hook are refused before starting Orca", async ({ page }) => {
  const engines: string[] = [];
  page.on("worker", (worker) => engines.push(worker.url()));
  for (const input of [{ ...stl, buffer: Buffer.from("not a mesh") }, translated(project.buffer, 30, true)]) {
    await file(page).setInputFiles(input);
    await expect(status(page)).toHaveText("Invalid or unsupported model");
    await expect(slice(page)).toBeDisabled();
    await expect(link(page)).toHaveCount(0);
  }
  expect(engines).toEqual([]);
  await file(page).setInputFiles(stl);
  await checkSlice(page, 33);
});

test("missing worker support reports unavailability without a substitute", async ({ page }) => {
  await page.evaluate(() => Object.defineProperty(window, "Worker", { value: undefined }));
  await file(page).setInputFiles(stl);
  await slice(page).click();
  await expect(status(page)).toHaveText("Engine unavailable");
  await expect(link(page)).toHaveCount(0);
});
