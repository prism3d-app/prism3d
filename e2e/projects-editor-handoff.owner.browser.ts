import { libraryEditorScenarios } from "./library-editor-handoff";
import { test } from "./owner-session";

for (const { title, run } of libraryEditorScenarios) {
  test(title, ({ page }) => run(page));
}
