import { verifyInstalledEngineControls } from "./cad-engine-controls";
import { test } from "./owner-session";

test("installed Workspace keeps engine defaults, design pins and permission separate", async ({ page }) => {
  await verifyInstalledEngineControls(page);
});
