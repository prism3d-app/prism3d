import { resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import type * as Open from "../../../apps/cad/web/src/open/open-design";
import type { SavedDesign } from "../../../apps/cad/web/src/open/saved-design";

export const served = (file: string) => encodeURI(`/@fs${resolve(import.meta.dirname, file)}`);
export const files = {
  handle: served("../../../apps/cad/web/src/open/open-design.ts"),
  worker: served("part.worker.ts"),
};

export async function signIn(page: Page, profile: string, address = "/workspace/cad") {
  await page.route("**/api/session/permissions", (route) =>
    route.fulfill({ json: { role: "member", profile, version: 1, printer_ids: null } }),
  );
  await page.goto(address);
  await expect(page.getByRole("button", { name: "Blank design" })).toBeVisible();
}

/**
 * No tool can change a design yet, so this does what one will: it adds a size and closes the design at once. `saved` is
 * the revision in Library that it changes.
 */
export async function changeAndClose(page: Page, name: string, saved?: SavedDesign) {
  await page.evaluate(
    async ({ handle, worker, name, saved }) => {
      const { OpenDesign }: typeof Open = await import(handle);
      const design = new OpenDesign(
        name,
        { units: "mm", parameters: [], steps: [], bodies: [] },
        { profile: "maker", saved },
        () => new Worker(worker, { type: "module" }),
      );
      await design.opened;
      void design.run({ type: "parameter.add", name: "wall", kind: "length", value: "2 mm" });
      design.close();
    },
    { ...files, name, saved },
  );
}

export const unsaved = (page: Page) => page.getByRole("list", { name: "Not saved yet" });
