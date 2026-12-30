import { expect, type Page } from "@playwright/test";
import { chromiumForSetup } from "./chromium-for-setup";
import { hosts, machines, ownerRows } from "./owner-database";
import { localFilamentSetup } from "./owner-local-sign-in";
import { enroll } from "./owner-passkey";
import { ownerSandbox, ownerState } from "./owner-session";
import { releaseManifest } from "./release-document";
import { expectUnauthorized, setUpWorkshop } from "./sign-in";

// Check the new administrator against the selected Host store. Each app
// separately verifies its own data, not just a healthy database service.
async function verifyStores(page: Page, owner: keyof typeof hosts, profile: unknown) {
  if (typeof profile !== "string") throw new Error("Missing owner profile");
  expect(ownerRows(hosts[owner], (uuid) => `select ${uuid("id")} as id, workshop_role from profiles`)).toEqual([
    { id: profile.replaceAll("-", ""), workshop_role: "admin" },
  ]);
  if (owner !== "printers") return;
  const policy = await page.request.get("/api/printers/recording-policy");
  expect(policy.status()).toBe(200);
  const { revision } = await policy.json();
  if (typeof revision !== "string") throw new Error("Missing policy revision");
  expect(ownerRows(machines, (uuid) => `select ${uuid("revision")} as revision from print_recording_policy`)).toEqual([
    { revision: revision.replaceAll("-", "") },
  ]);
  console.log(`Verified Host and Machines on ${process.env["PRISM3D_E2E_ENGINE"]}`);
}

export default async function setupOwner() {
  const { owner, baseURL, code } = ownerSandbox();
  const browser = await chromiumForSetup();
  try {
    const page = await browser.newPage({ baseURL });
    const collection = {
      printers: "/api/printers",
      filament: "/api/filament/spools",
      projects: "/api/projects/library",
    };
    await expectUnauthorized(page.request, [collection[owner]]);
    if (owner === "printers") {
      await setUpWorkshop(page, code);
    } else if (owner === "filament") {
      await localFilamentSetup(page, baseURL, code);
    } else {
      const path = "/workspace/library";
      await page.goto(`/login?next=${path}`);
      await enroll(page, "Set up", "Ada", code);
      await expect(page).toHaveURL(path);
    }
    const session = await page.request.get("/api/session/permissions");
    expect(session.status()).toBe(200);
    const access = await session.json();
    expect(access).toMatchObject({ role: "admin" });
    // Every release with Projects has CAD and Slicer, and every release with Filament has Automations.
    const companions = { projects: ["cad", "slicer"], filament: ["automations"], printers: [] };
    const installed = [owner, ...companions[owner], "help", "settings"];
    expect((await releaseManifest(page)).apps.map(({ id }) => id).sort()).toEqual(installed.sort());
    await verifyStores(page, owner, access.profile);
    process.env[ownerState] = JSON.stringify(await page.context().storageState());
  } finally {
    await browser.close();
  }
  return () => {
    delete process.env[ownerState];
  };
}
