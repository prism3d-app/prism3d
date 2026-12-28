import { savesNewDesigns } from "./cad-save";
import { test } from "./owner-session";

test("a design started in CAD is saved to a new project and to an existing one, each only once", async ({ page }) => {
  await savesNewDesigns(page, "Weather station");
});
