import { expect, test } from "@playwright/test";
import { expectCleanVisits, watchVisits } from "../visits";
import { openSettings } from "./fixture";

for (const role of ["member", "admin"] as const) {
  test(`opening and leaving Settings repeatedly as ${role} leaves nothing running`, async ({ page }) => {
    await watchVisits(page);
    const unexpected = await openSettings(page, role);
    await expectCleanVisits(page, () =>
      expect(page.getByRole("navigation", { name: "Settings categories" })).toBeVisible(),
    );
    expect(unexpected).toEqual([]);
  });
}
