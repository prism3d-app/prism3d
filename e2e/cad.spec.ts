import { test } from "@playwright/test";
import { savesNewDesigns, savesRevisions } from "./cad-save";
import { signIn } from "./sign-in";

test("a design started in CAD is saved to a new project and to an existing one, and changes to it as revisions", async ({
  page,
}) => {
  await signIn(page);
  await savesNewDesigns(page, "Weather station");
  await savesRevisions(page, "Weather station");
});
