import { expect, test } from "@playwright/test";
import { capture, fixedWorkshop } from "../../visual";
import { openVisualFleet } from "./visual-fleet";
import { card } from "./workshop-fixture";

fixedWorkshop();

test("capture the fleet with a printing and an idle card", async ({ page }, info) => {
  await openVisualFleet(page);
  const printing = card(page, "Atlas");
  const idle = card(page, "Luna");
  for (const article of [printing, idle]) {
    await expect(article.getByRole("heading", { name: "Temperatures" })).toBeVisible();
  }
  await expect(printing.getByRole("progressbar", { name: "Job progress" })).toBeVisible();
  await expect(printing.getByRole("button", { name: "Pause" })).toBeVisible();
  const hideOffline = page.getByRole("checkbox", { name: "Hide offline" });
  await hideOffline.check();
  const root = "apps/printers/web/src/elements";
  const sources = [
    `${root}/card/card.ts`,
    `${root}/card/card.css`,
    `${root}/card/connection.css`,
    `${root}/controls/controls.css`,
    `${root}/fleet/fleet.css`,
    `${root}/fleet/grid.css`,
    `${root}/job/job.css`,
    `${root}/job/job.ts`,
    `${root}/readings/readings.css`,
    "shared/web/document.css",
    "shared/web/field.css",
  ];
  await capture(page, info, "fleet", {
    "selected-status": {
      locator: page.getByRole("button", { name: "All printers: 2", exact: true }),
      sources: [`${root}/fleet/toolbar.ts`, `${root}/fleet/status.css`],
    },
    "wifi-status": { locator: printing.getByRole("listitem", { name: "Wi-Fi signal" }), sources },
    "active-reading": {
      locator: printing.getByRole("button", { name: /^Right / }),
      sources: [...sources, `${root}/readings/tile.ts`],
    },
    "printing-card": { locator: printing, sources },
    "idle-card": { locator: idle, sources },
    "printer-name": {
      locator: printing.getByRole("heading", { name: "Atlas" }),
      sources: [`${root}/card/card-menu.ts`, `${root}/card/card.css`, `${root}/fleet/fleet.css`],
    },
    search: {
      locator: page.getByRole("textbox", { name: "Find a printer" }),
      sources: [`${root}/fleet/toolbar.ts`, `${root}/fleet/fleet.css`, "shared/web/field.css"],
    },
    "hide-offline": {
      locator: hideOffline,
      sources: [
        `${root}/fleet/toolbar.ts`,
        `${root}/fleet/fleet.css`,
        "shared/web/document.css",
        "shared/web/checkbox.css",
        "shared/web/checkbox-tick.svg",
      ],
    },
  });
});
