import { test } from "@playwright/test";
import { checkBuildVolume } from "../../slicer-build-volume";
import { userSession } from "../session";

test("only the affected plate is outside the selected build volume, and undo restores slice admission", async ({
  page,
}) => {
  await userSession(page);
  await checkBuildVolume(page);
});
