import { expect, test } from "@playwright/test";
import { userSession } from "../session";
import { expectCleanVisits, watchVisits } from "../visits";

for (const [address, heading] of [
  ["/help", "Help"],
  ["/help/help/workshop", "Find your way around Prism3D"],
] as const) {
  test(`opening and leaving ${address} repeatedly leaves nothing running`, async ({ page }) => {
    await userSession(page);
    await watchVisits(page);
    await page.goto(address);
    await expectCleanVisits(page, () =>
      expect(page.getByRole("main").getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible(),
    );
  });
}
