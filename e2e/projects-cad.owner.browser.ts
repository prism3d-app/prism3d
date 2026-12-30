import { keepsOneEditor } from "./cad-lock";
import { savesNewDesigns, savesRevisions } from "./cad-save";
import { sourceSurvives } from "./cad-source-recovery";
import { test } from "./owner-session";

test("a design started in CAD is saved to a new project and to an existing one, and changes to it as revisions, one editor at a time", async ({
  page,
}) => {
  await savesNewDesigns(page, "Weather station");
  await savesRevisions(page, "Weather station");
  await keepsOneEditor(page, "Weather station");
});

test("the source survives undo, an interrupted save, and a cold reopen in Workspace", async ({ page }, info) => {
  await sourceSurvives(page, info, "Workspace");
});
