import { test } from "@playwright/test";
import { keepsOneEditor } from "./cad-lock";
import { savesNewDesigns, savesRevisions } from "./cad-save";
import { signIn } from "./sign-in";

test("a design started in CAD is saved to a new project and to an existing one, and changes to it as revisions, one editor at a time", async ({
  page,
}) => {
  await signIn(page);
  await savesNewDesigns(page, "Weather station");
  await savesRevisions(page, "Weather station");
  await keepsOneEditor(page, "Weather station");
});
