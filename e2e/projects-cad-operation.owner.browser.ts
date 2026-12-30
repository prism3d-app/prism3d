import { verifyInstalledCadOperation } from "./cad-operation";
import { test } from "./owner-session";

test("installed Workspace bounds and recovers signed CAD fixture work without changing the design", async ({
  page,
}) => {
  await verifyInstalledCadOperation(page);
});
