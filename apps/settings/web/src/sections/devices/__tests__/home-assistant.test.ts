import { afterEach, expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { core, simulatedDevices } from "../../../../../../../shared/web/__tests__/device-fixture";
import { cleanup, click, enter, place, settings, submit } from "../../sign-in/__tests__/fixture";
import { SettingsDevices } from "../section";

afterEach(cleanup);
const saved = { url: "https://core.example", revision: "saved", token_saved: true };
const empty = { url: null, token_saved: false };

async function connect(status: number, existing = false) {
  const kit = simulatedDevices(false);
  const section = new SettingsDevices();
  const writes: unknown[] = [];
  section.settings = settings(
    async (url, init) => {
      if (url !== "/api/settings/home-assistant") return new Response(null, { status: 404 });
      if (init.method !== "PUT") return Response.json(existing ? saved : empty);
      writes.push(JSON.parse(String(init.body)));
      if (status === 200) kit.connections.push(core);
      return Response.json(status === 200 ? saved : { error: "synthetic" }, { status });
    },
    { devices: kit.devices, climate: true },
  );
  place(section);
  await click("Add connection");
  await click("Home Assistant");
  await screen.findByLabelText("Access token");
  enter("Home Assistant URL", "https://core.example/");
  enter("Access token", "synthetic");
  await submit("Test and save");
  return writes;
}

test("Core setup uses the existing Host save route and never exposes the token again", async () => {
  const writes = await connect(200);
  await click("Home Assistant");
  await click("Manage connection");
  expect(writes).toEqual([{ url: "https://core.example", token: "synthetic" }]);
  expect(screen.queryByLabelText("Access token")).toBeNull();
  expect(document.body.textContent).not.toContain("synthetic"); // allow-text-assert: no credential on the saved card.
});

test("a connection saved by another Admin cannot be replaced by a new connection draft", async () => {
  const writes = await connect(200, true);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("changed");
  expect(writes).toEqual([]);
});

test.each([
  [403, "denied"],
  [409, "changed"],
  [422, "invalid"],
  [500, "uncertain"],
] as const)("Core save refusal %i never echoes a secret", async (status, code) => {
  await connect(status);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(code);
  expect(document.body.textContent).not.toContain("synthetic"); // allow-text-assert: no credential in an error.
});
