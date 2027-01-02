import { expect, type Page } from "@playwright/test";
import { joinWorkshop } from "./owner-passkey";
import { moveFittedPartsToHolding } from "./printers-parts-flow";

const preferred = "/api/slicer/preferred";
const target = { maker: "other", model: "snapmaker-u1", nozzle_microns: 600 };

export async function checkStandaloneTarget(page: Page) {
  const data = { connected: "b09c2460-ab2f-432d-b213-fd2ea1f97002", target };
  const refused = await page.request.post(preferred, { data });
  expect(refused.status()).toBe(503);
  expect(await refused.json()).toEqual({ code: "dependency" });
  const model = await page.request.post(preferred, { data: { target } });
  expect(model.status()).toBe(200);
  expect(await model.json()).toBe("orca_slicer");
}

async function restrictControl(admin: Page, user: Page) {
  const { profile, version } = await joinWorkshop(admin, user, "Clover", "/workspace/library");
  await user.goto("about:blank");
  const restricted = await admin.request.put(`/api/people/${profile}/access`, {
    data: { role: "user", suspended: false, version, printer_ids: [] },
  });
  expect(restricted.status()).toBe(204);
  expect((await user.request.post(preferred, { data: { target } })).status()).toBe(401);
  await user.goto("/login?next=/workspace/library");
  await user.getByRole("button", { name: "Sign in with a passkey" }).click();
  await expect(user).toHaveURL("/workspace/library");
  const access = await user.request.get("/api/session/permissions");
  expect(await access.json()).toMatchObject({ role: "user", profile, printer_ids: [] });
}

/** The real proxy, Projects and Machines must agree even when no engine is installed. */
export async function checkSliceTarget(admin: Page, user: Page) {
  const added = await admin.request.post("/api/printers", {
    data: { name: "Slice fixture", model: "snapmaker-u1", address: "127.0.0.1:9090", token: "slice-fixture" },
  });
  expect(added.status()).toBe(201);
  const connected: unknown = (await added.json()).id;
  if (typeof connected !== "string") throw new Error("Missing fixture printer ID");
  const printer = { connected, target };
  const headers = { "X-Prism3D-Role": "admin", "X-Prism3D-Profile": "72224391-68ec-417c-9dd4-c94f3e47e646" };
  const read = () => user.request.post(preferred, { data: printer, headers });
  expect((await read()).status()).toBe(401);
  await restrictControl(admin, user);
  await expect
    .poll(async () => (await user.request.get("/api/printers")).json())
    .toContainEqual(
      expect.objectContaining({
        id: connected,
        toolheads: expect.arrayContaining([
          expect.objectContaining({ nozzle: expect.objectContaining({ diameter: 0.4 }) }),
        ]),
      }),
    );
  const selected = await read();
  expect(selected.status()).toBe(200);
  expect(await selected.json()).toBe("orca_slicer");
  const light = await user.request.post(`/api/printers/${connected}/controls`, {
    headers,
    data: { control: "light_on", automatic: false },
    maxRedirects: 0,
  });
  expect(light.status()).toBe(403);
  const fleet = await admin.request.get("/api/printers");
  expect(await fleet.json()).toContainEqual(expect.objectContaining({ id: connected, light_on: false }));
  const configure = { data: { printer, server: "prusa_slicer" }, headers };
  const denied = await user.request.put(preferred, configure);
  expect(denied.status()).toBe(403);
  expect(await denied.json()).toEqual({ code: "forbidden" });
  for (const mismatch of [{ maker: "prusa" }, { model: "prusa-mk4" }]) {
    const refused = await user.request.post(preferred, { data: { connected, target: { ...target, ...mismatch } } });
    expect(refused.status()).toBe(422);
    expect(await refused.json()).toEqual({ code: "invalid" });
  }
  expect((await admin.request.put(preferred, configure)).status()).toBe(200);
  expect(await (await read()).json()).toBe("prusa_slicer");
  await moveFittedPartsToHolding(admin, connected);
  expect((await admin.request.delete(`/api/printers/${connected}`)).status()).toBe(204);
  const missing = await read();
  expect(missing.status()).toBe(404);
  expect(await missing.json()).toEqual({ code: "not_found" });
}
