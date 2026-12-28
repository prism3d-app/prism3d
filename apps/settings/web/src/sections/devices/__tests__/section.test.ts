import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { candidate, core, meter, simulatedDevices } from "../../../../../../../shared/web/__tests__/device-fixture";
import type { DeviceSettings, Enrollment } from "../../../../../../../shared/web/src/devices/contracts";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import { cleanup, click, enter, place, runtime, settings, submit } from "../../sign-in/__tests__/fixture";
import { catalog } from "../api";
import { setupInput } from "../providers";
import { SettingsDevices } from "../section";

afterEach(cleanup);

function open(devices: DeviceSettings, context: Partial<SectionContext> = {}) {
  const section = new SettingsDevices();
  section.settings = settings(async () => new Response(null, { status: 404 }), { devices, ...context });
  return place(section);
}

async function choose(...names: string[]) {
  for (const name of names) await click(name);
}

test("only the selected provider receives its setup fields; MQTT cannot configure a switch", async () => {
  const accepted: Enrollment[] = [];
  const kit = simulatedDevices(false);
  open({
    ...kit.devices,
    enroll: async (input) => {
      accepted.push(input);
      return { data: null };
    },
  });
  await choose("Add connection", "MQTT");
  await screen.findByLabelText("Device prefix");
  expect(screen.queryByRole("option", { name: "Switch" })).toBeNull();
  expect(setupInput("MQTT", new FormData())).toBeNull();
  enter("Connection name", "Subscribe");
  enter("Broker IPv4 address", "192.168.1.9");
  enter("Username", "read-only");
  enter("Password", "fictional");
  enter("Device prefix", "shop/bench");
  enter("CA certificate (base64 DER)", "fixture");
  enter("Availability topic", "shop/bench/online");
  enter("Measurement topic", "shop/bench/watts");
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "power" } });
  await submit("Test and save");
  await screen.findByRole("button", { name: "Add connection" });
  expect(accepted).toEqual([
    {
      provider: "MQTT",
      name: "Subscribe",
      address: "192.168.1.9",
      username: "read-only",
      password: "fictional",
      certificate: "fixture",
      prefix: "shop/bench",
      availability: "shop/bench/online",
      topic: "shop/bench/watts",
      measurement: "power",
    },
  ]);
  await choose("Add connection", "ESPHome");
  await screen.findByLabelText("Encryption key");
  expect(screen.queryByLabelText("Device prefix")).toBeNull();
  enter("Connection name", "Node");
  enter("Device IPv4 address", "192.168.1.10");
  enter("Encryption key", "fictional");
  enter("Verified MAC address", "02:00:00:00:00:02");
  await submit("Test and save");
  await waitFor(() =>
    expect(accepted[1]).toEqual({
      provider: "ESPHome",
      name: "Node",
      address: "192.168.1.10",
      key: "fictional",
      mac: "02:00:00:00:00:02",
    }),
  );
});

test.each(["Matter", "HomeKit"] as const)(
  "%s pairing conflict clears the code, without replay or a saved source",
  async (provider) => {
    const kit = simulatedDevices(false);
    kit.fault.setup = "conflict";
    open(kit.devices);
    const label = provider === "HomeKit" ? "Eight-digit setup code" : "Manual pairing code";
    await choose("Add connection", provider);
    await screen.findByLabelText(label);
    enter("Connection name", "Sensor");
    enter(label, provider === "HomeKit" ? "00335566" : "00112233445");
    await submit("Pair");
    expect((await screen.findByRole("alert")).dataset["code"]).toBe("conflict");
    await choose("Reload", "Add connection", provider);
    expect((await screen.findByLabelText<HTMLInputElement>(label)).value).toBe("");
    expect(kit.connections).toEqual([]);
  },
);

test("a Tasmota connection defaults to monitoring and never returns a password", async () => {
  const kit = simulatedDevices(false);
  let enrollment: Enrollment | undefined;
  open({
    ...kit.devices,
    enroll: async (input, context) => {
      enrollment = input;
      return kit.devices.enroll(input, context);
    },
  });
  await choose("Add connection", "Tasmota");
  await screen.findByLabelText("Web password");
  enter("Connection name", "Bench");
  enter("Device IPv4 address", "192.168.1.11");
  enter("Web password", "synthetic-password");
  enter("Verified MAC address", "02:00:00:00:00:03");
  await submit("Test and save");
  await choose("Bench");
  expect((await screen.findByRole("status")).dataset["state"]).toBe("connected");
  expect(enrollment).toMatchObject({ provider: "Tasmota", dedicated: false, name: "Bench" });
  expect(document.body.textContent).not.toContain("synthetic-password"); // allow-text-assert: no password in saved state.
  await choose("Find devices", "Bench · Power");
  expect(screen.queryByRole("button", { name: "Confirm link" })).toBeNull();
  await click("Cancel");
});

test("the ESPHome probe stays pending until the Admin chooses exact sensor identities", async () => {
  const kit = simulatedDevices(false);
  const selections: unknown[] = [];
  open({
    ...kit.devices,
    confirmSensors: async (probe, sensors) => {
      selections.push({ probe, sensors });
      return { data: null };
    },
  });
  await choose("Add connection", "ESPHome");
  await submit("Test and save");
  fireEvent.click(await screen.findByRole("checkbox", { name: "Cabinet · Humidity" }));
  expect(selections).toEqual([]);
  await submit("Save selection");
  await waitFor(() => expect(selections).toEqual([{ probe: "node-review", sensors: ["climate"] }]));
});

test("a dedicated plug cannot be registered without authentication", async () => {
  const kit = simulatedDevices(false);
  open(kit.devices);
  await choose("Add connection", "Tasmota");
  fireEvent.click(await screen.findByRole("checkbox"));
  await submit("Test and save");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("invalid");
  expect(kit.connections).toEqual([]);
});

test("an unavailable Core does not block a direct source or expose manual setup in ingress", async () => {
  const kit = simulatedDevices(false);
  kit.connections.push({ ...core, state: "unavailable" }, meter);
  open(kit.devices, { ingressPath: "/supervisor" });
  await click("Home Assistant");
  expect((await screen.findByRole("status")).dataset["state"]).toBe("unavailable");
  expect(screen.queryByRole("button", { name: "Find devices" })).toBeNull();
  kit.connections[0] = core;
  await click("Check again");
  await waitFor(() => expect(screen.getByRole("status").dataset["state"]).toBe("connected"));
  await choose("Done", "Add connection");
  await screen.findByRole("button", { name: "Tasmota" });
  expect(screen.queryByRole("button", { name: "Home Assistant" })).toBeNull();
  expect(screen.queryByLabelText("Access token")).toBeNull();
  await choose("Cancel", "Find devices", "Bench meter", "Cancel");
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Find devices" })));
});

test("discovery rejects duplicate identity and a rotated configuration before showing a target", () => {
  const first = candidate(meter, "power");
  expect(catalog(meter, [first, first])).toEqual({ error: "ambiguous" });
  expect(catalog({ ...meter, revision: "new" }, [first])).toEqual({ error: "changed" });
  expect(catalog(core, [first])).toEqual({ error: "changed" });
});

test("possible duplicate sources need separate discovery and an explicit choice", async () => {
  const kit = simulatedDevices();
  open({
    ...kit.devices,
    discover: async (connection) => ({
      data: [{ ...candidate(connection, "power"), possibleDuplicates: connection === core ? [] : [core.source] }],
    }),
  });
  await choose("Find devices", "Bench meter", "Bench meter · Power", "Home Assistant");
  await screen.findByRole("button", { name: "Home Assistant outlet · Power" });
  expect(screen.queryByRole("button", { name: "Bench meter · Power" })).toBeNull();
  expect(kit.edits).toEqual([]);
});

test("failed and empty discovery do not fall through to another provider", async () => {
  const kit = simulatedDevices();
  let failed = true;
  open({ ...kit.devices, discover: async () => (failed ? { error: "unavailable" } : { data: [] }) });
  await choose("Find devices", "Home Assistant");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  failed = false;
  await choose("Reload", "Find devices", "Home Assistant");
  await waitFor(() => expect(screen.getByRole("status").dataset["state"]).toBe("empty"));
  expect(screen.queryByRole("button", { name: "Bench meter · Power" })).toBeNull();
});

test("a port can cancel one request without cancelling its discovery or losing the placement signal", async () => {
  const kit = simulatedDevices();
  const request = new AbortController();
  const received = Promise.withResolvers<{ transport: AbortSignal; operation: AbortSignal }>();
  let transport: AbortSignal | undefined;
  const section = new SettingsDevices();
  section.settings = settings(
    async (_, init) => {
      transport = init.signal ?? undefined;
      return new Response(null, { status: 204 });
    },
    {
      devices: {
        ...kit.devices,
        discover: async (_, context) => {
          await context.request("probe", { signal: request.signal });
          if (!transport) throw new Error("Missing transport signal");
          received.resolve({ transport, operation: context.signal });
          return { data: [] };
        },
      },
    },
  );
  place(section);
  await choose("Find devices", "Home Assistant");
  const signals = await received.promise;
  request.abort();
  expect(signals.transport.aborted).toBe(true);
  expect(signals.operation.aborted).toBe(false);
});

test("lost Admin authority clears setup and cancels discovery even if the provider replies late", async () => {
  const kit = simulatedDevices();
  const started = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<void>();
  const section = open({
    ...kit.devices,
    discover: async (_, context) => {
      started.resolve(context.signal);
      await reply.promise;
      return { data: [candidate(core, "power")] };
    },
  });
  await choose("Find devices", "Home Assistant");
  const signal = await started.promise;
  runtime().setSession(null);
  reply.resolve();
  await waitFor(() => expect(section.childElementCount).toBe(0));
  expect(signal.aborted).toBe(true);
});

test("retry after a failed inventory respects revoked permission", async () => {
  const kit = simulatedDevices();
  let failure = true;
  open({
    ...kit.devices,
    connections: async () => {
      if (failure) throw new Error("transport");
      return { error: "denied" };
    },
  });
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  failure = false;
  await choose("Try again");
  await waitFor(() => expect(screen.getByRole("alert").dataset["code"]).toBe("denied"));
  expect(screen.queryByRole("button")).toBeNull();
});

test("Escape discards the setup draft and restores provider focus", async () => {
  open(simulatedDevices(false).devices);
  await choose("Add connection", "HomeKit");
  fireEvent.keyDown(await screen.findByLabelText("Eight-digit setup code"), { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "HomeKit" })));
  await choose("Cancel");
  const add = await screen.findByRole("button", { name: "Add connection" });
  fireEvent.keyDown(add, { key: "Escape" });
  expect(document.activeElement).toBe(add);
});
