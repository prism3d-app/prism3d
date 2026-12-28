import { test } from "@playwright/test";
import { savesNewDesigns } from "./cad-save";
import { signIn } from "./sign-in";

test("a design started in CAD is saved to a new project and to an existing one, each only once", async ({ page }) => {
  await signIn(page);
  await savesNewDesigns(page, "Weather station");
});
