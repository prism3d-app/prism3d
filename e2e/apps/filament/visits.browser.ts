import { expect, test } from "@playwright/test";
import {
  card,
  charcoalPage,
  overview,
  polyterra,
  page as results,
} from "../../../apps/filament/web/src/catalog/__tests__/fixtures";
import type { OnePlace, Places } from "../../../apps/filament/web/src/data/places";
import { chip, place } from "../../../apps/filament/web/src/places/__tests__/answers";
import { jade } from "../../../apps/filament/web/src/receive/__tests__/fixtures";
import { expectCleanVisits, expectNoReturn, leavePage, watchVisits } from "../visits";
import { emptyStock, fixture, json } from "./api";
import { librarySpool, stockWith } from "./stock";

const shelf = place("SH2", "Fixture shelf");
const answers = {
  "GET /api/filament/spools": json(stockWith([librarySpool])),
  "GET /api/filament/spools/on-order": json({ spools: [jade] }),
  "GET /api/filament/spools/K7Q2M": json(librarySpool),
  "GET /api/filament/catalog": json(overview),
  "GET /api/filament/catalog/filaments": json(results([card("polymaker-polyterra-pla", "PolyTerra PLA")])),
  "GET /api/filament/catalog/filaments/polymaker-polyterra-pla": json(polyterra),
  "GET /api/filament/catalog/colors/polyterra-black": json(charcoalPage),
  "GET /api/filament/places": json({ places: [], not_placed: [chip("J4DWT", "Jade White")] } satisfies Places),
  "GET /api/filament/places/SH2": json({ place: { ...shelf, path: shelf.name }, shelf: emptyStock } satisfies OnePlace),
  "GET /api/ai/models/invoice": json({ preferred: null, backup: null }),
};

for (const [address, title] of [
  ["/filament/spools", "PolyTerra PLA"],
  ["/filament/spools/new", "How would you like to start?"],
  ["/filament/spools/K7Q2M", "Library label"],
  ["/filament/catalog", "PolyTerra PLA"],
  ["/filament/catalog/polymaker-polyterra-pla", "Your spools"],
  ["/filament/catalog/colors/polyterra-black", "Catalog label"],
  ["/filament/places", "Holding"],
  ["/filament/places/SH2", "Place code"],
  ["/filament/import", "Which kind of file?"],
  ["/filament/invoice", "Choose one purchase document"],
  ["/filament/receive?spools=J4DWT", "Still on order"],
] as const) {
  test(`opening and leaving ${address} repeatedly leaves nothing running`, async ({ context, page }) => {
    await fixture(context, answers);
    await watchVisits(page);
    await page.goto(address);
    await expectCleanVisits(page, () => expect(page.getByRole("heading", { name: title })).toBeVisible());
  });
}

test("deleting a place that finishes after leaving does not bring Filament back", async ({ context, page }) => {
  const removal = Promise.withResolvers<void>();
  await fixture(context, {
    ...answers,
    "DELETE /api/filament/places/SH2": async (route) => {
      await removal.promise;
      await route.fulfill({ status: 204 });
    },
  });
  await watchVisits(page);
  await page.goto("/filament/places/SH2");
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Delete place" }).click();
  const answered = page.waitForResponse((response) => response.request().method() === "DELETE");
  await leavePage(page);
  await page.evaluate(() => history.pushState(null, "", "/workspace/library"));
  removal.resolve();
  await answered;
  await expectNoReturn(page, "/workspace/library");
});
