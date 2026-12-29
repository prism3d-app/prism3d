import type { Page } from "@playwright/test";
import { loadFigtree } from "../../visual";
import { listPath, printer, workshopApi } from "./workshop-fixture";

export async function openVisualFleet(page: Page) {
  // No camera or updating stream. Both cards have fixed readings and no device connection.
  await workshopApi(page, () => [
    printer("atlas", "Atlas", {
      job_state: "printing",
      job_name: "bracket.gcode",
      job_progress: 0.62,
      toolheads: [
        { label: "Left", temperature: 35, target: 0, active: false },
        { label: "Right", temperature: 221, target: 225, active: true },
      ],
      chamber_temp: 32,
      details: { wifi_dbm: -58, bed_target: 60 },
    }),
    printer("luna", "Luna"),
  ]);
  // Chromium can keep the fallback baseline inside a native select after a font swap.
  // The list response creates Group by, so load Figtree before its first layout.
  await page.route(listPath, async (route) => {
    await loadFigtree(page);
    await route.fallback();
  });
  await page.goto("/");
}
