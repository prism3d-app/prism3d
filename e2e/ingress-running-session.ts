import { expect, test } from "@playwright/test";
import { guardIngress, session } from "./ingress-session";
import { answerAccess, heldDesign, keepsRunning, restoreAccess } from "./running-session";
import { samePage } from "./same-page";
import { installStandIn } from "./stand-in-app";

test("a session keeps running under the Supervisor prefix until access ends", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const member = await session(page.request, "member");
  const check = await guardIngress(page, member);
  await installStandIn(page, member.prefix);
  await page.goto(`${member.prefix}/filament`);
  const same = samePage(page);
  const { app, before, sections } = await keepsRunning(page);
  expect(sections).toEqual(["My spools", "Catalog", "Places", "Help", "Settings"]);
  await expect(page).toHaveURL(`${member.prefix}/stand-in`);

  await answerAccess(page, 503);
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(app.design).toHaveCount(0);
  expect(await app.held()).toEqual([heldDesign]);
  await restoreAccess(page);
  await app.expectSame(before);

  const closed = before.worker.waitForEvent("close");
  await member.change("expire");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await closed;
  expect(await app.held()).toEqual([]);
  same();
  await check();
});
