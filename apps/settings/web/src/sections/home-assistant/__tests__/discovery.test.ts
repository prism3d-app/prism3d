import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { addSensor, connected, devicesPath, plug, powerDevicesPath, powerSource, source, weather } from "./fixtures";

const upper = {
  id: "upper",
  name: "Upper shelf monitor",
  area: "Storage room",
  entities: [
    { id: "sensor.upper_temperature", name: "Shelf temperature", kind: "temperature", state: "19", unit: "°C" },
  ],
};
const shelf = { ...weather, name: "Bench shelf monitor", area: "Workshop" };
const meter = {
  ...plug,
  id: "plug",
  entities: [
    { id: "switch.plug", name: "Outlet", kind: "plug_state", state: "off", unit: null },
    { id: "sensor.watts", name: "Watts", kind: "power", state: "186", unit: "W" },
    { id: "sensor.energy", name: "Energy", kind: "energy", state: "38.62", unit: "kWh" },
  ],
};

test("place discovery includes dryer meters and searches device names and areas without case sensitivity", async () => {
  const api = connected();
  api.json(devicesPath, { ...source, devices: [shelf, upper, meter] });
  const dialog = await addSensor(api);
  fireEvent.click(dialog.getByRole("button", { name: "Place sensor" }));
  const search = await dialog.findByRole("searchbox", { name: "Search devices" });
  const results = () => within(dialog.getByRole("list"));
  expect(results().getAllByRole("button")).toHaveLength(3);

  fireEvent.input(search, { target: { value: "SHELF" } });
  await waitFor(() => expect(results().getAllByRole("button")).toHaveLength(2));
  expect(results().queryByRole("button", { name: /^Smart plug/ })).toBeNull();
  fireEvent.input(search, { target: { value: "STORAGE ROOM" } });
  await waitFor(() => expect(results().getAllByRole("button")).toHaveLength(1));
  expect(results().getByRole("button", { name: /^Upper shelf monitor/ }).tagName).toBe("BUTTON");
  fireEvent.input(search, { target: { value: "elsewhere" } });
  await waitFor(() => expect(dialog.queryByRole("list") === null).toBe(true));
  expect(dialog.queryByRole("alert")).toBeNull();

  fireEvent.input(search, { target: { value: "" } });
  fireEvent.click(await dialog.findByRole("button", { name: /^Smart plug/ }));
  const choices = within(await api.page.findByRole("dialog", { name: "Choose compatible entities" }));
  expect(optionValues(choices, "Live power · optional")).toEqual(["", "sensor.watts"]);
  expect(optionValues(choices, "Cumulative energy · optional")).toEqual(["", "sensor.energy"]);
  expect(choices.queryByRole("combobox", { name: "Plug state · optional" })).toBeNull();
  await choices.findByRole("combobox", { name: "Link to place" });
  expect(optionValues(choices, "Link to place")).toEqual(["", "DRYER"]);
});

function optionValues(panel: ReturnType<typeof within>, name: string) {
  const select = within(panel.getByRole("combobox", { name }));
  return select.getAllByRole("option").map((option) => option.getAttribute("value"));
}

test("climate choices belong to one device and are cleared when a different device is selected", async () => {
  const api = connected();
  api.json(devicesPath, { ...source, devices: [shelf, upper] });
  const dialog = await addSensor(api);
  fireEvent.click(dialog.getByRole("button", { name: "Place sensor" }));
  fireEvent.click(await dialog.findByRole("button", { name: /^Bench shelf monitor/ }));
  const choices = within(await api.page.findByRole("dialog", { name: "Choose compatible entities" }));
  expect(optionValues(choices, "Humidity · optional")).toEqual(["", "sensor.humidity"]);
  expect(optionValues(choices, "Temperature · optional")).toEqual(["", "sensor.temperature"]);
  fireEvent.change(choices.getByRole("combobox", { name: "Humidity · optional" }), {
    target: { value: "sensor.humidity" },
  });
  expect((await choices.findByRole("status")).textContent).toBe("43 %");
  expect(choices.getByRole<HTMLButtonElement>("button", { name: "Add sensor" }).disabled).toBe(true);

  fireEvent.click(choices.getByRole("button", { name: "Change device" }));
  fireEvent.click(await api.page.findByRole("button", { name: /^Upper shelf monitor/ }));
  await choices.findByRole("combobox", { name: "Temperature · optional" });
  expect(optionValues(choices, "Temperature · optional")).toEqual(["", "sensor.upper_temperature"]);
  expect(choices.getByRole<HTMLSelectElement>("combobox", { name: "Temperature · optional" }).value).toBe("");
  expect(choices.queryByRole("combobox", { name: "Humidity · optional" })).toBeNull();
  expect(choices.queryByRole("status")).toBeNull();
});

test("plug state, live power and energy stay separate, and Cancel restores focus without writing", async () => {
  const api = connected();
  const channels = meter.entities.map((entity, index) => ({ ...entity, id: `channel:${index + 1}` }));
  api.json(powerDevicesPath, { ...powerSource, devices: [{ ...plug, entities: channels }] });
  const opener = await api.page.findByRole("button", { name: "Add sensor" });
  const dialog = await addSensor(api);
  const searchHeading = dialog.getByRole("heading", { name: "Find a Home Assistant device" });
  expect(api.doc.activeElement === searchHeading).toBe(true);
  fireEvent.click(await dialog.findByRole("button", { name: /^Smart plug/ }));
  const choices = within(await api.page.findByRole("dialog", { name: "Choose compatible entities" }));
  const outlet = choices.getByRole("combobox", { name: "Plug state · optional" });
  const watts = choices.getByRole("combobox", { name: "Live power · optional" });
  const energy = choices.getByRole("combobox", { name: "Cumulative energy · optional" });
  expect(optionValues(choices, "Plug state · optional")).toEqual(["", "channel:1"]);
  expect(optionValues(choices, "Live power · optional")).toEqual(["", "channel:2"]);
  expect(optionValues(choices, "Cumulative energy · optional")).toEqual(["", "channel:3"]);
  const hint = api.doc.getElementById(outlet.getAttribute("aria-describedby") ?? "");
  expect(hint?.isConnected).toBe(true);
  expect(watts.hasAttribute("aria-describedby")).toBe(false);
  fireEvent.change(outlet, { target: { value: "channel:1" } });
  fireEvent.change(watts, { target: { value: "channel:2" } });
  fireEvent.change(energy, { target: { value: "channel:3" } });
  await waitFor(() =>
    expect(choices.getAllByRole("status").map((reading) => reading.textContent)).toEqual(["Off", "186 W", "38.62 kWh"]),
  );
  fireEvent.click(choices.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(api.doc.activeElement === opener).toBe(true));
  expect(api.page.queryByRole("dialog")).toBeNull();
  expect(api.page.queryByRole("button", { name: /^Edit Smart plug/ })).toBeNull();
  expect(api.requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

test("a refused discovery can be retried and a successful empty discovery is not an error", async () => {
  const api = connected();
  api.reply("GET", powerDevicesPath, () => new Response(null, { status: 502 }));
  const dialog = await addSensor(api);
  await dialog.findByRole("alert");
  expect(dialog.queryByRole("searchbox")).toBeNull();
  api.json(powerDevicesPath, { ...powerSource, devices: [] });
  fireEvent.click(dialog.getByRole("button", { name: "Retry" }));
  await dialog.findByRole("searchbox", { name: "Search devices" });
  expect(dialog.queryByRole("list")).toBeNull();
  expect(dialog.queryByRole("alert")).toBeNull();
  expect(dialog.queryByRole("button", { name: "Retry" })).toBeNull();
});

test("switching back to power never offers climate or cached power results while loading or after failure", async () => {
  const api = connected();
  const dialog = await addSensor(api);
  fireEvent.click(await dialog.findByRole("button", { name: /^Smart plug/ }));
  fireEvent.change(await dialog.findByLabelText("Link to printer"), { target: { value: "printer-1" } });
  fireEvent.change(dialog.getByLabelText("Live power · optional"), { target: { value: "channel:2" } });
  fireEvent.click(dialog.getByRole("button", { name: "Place sensor" }));
  fireEvent.click(await dialog.findByRole("button", { name: /^Weather station/ }));
  await dialog.findByLabelText("Link to place");
  expect(optionValues(dialog, "Live power · optional")).toEqual(["", "sensor.dryer_power"]);
  expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Live power · optional" }).value).toBe("");
  fireEvent.change(dialog.getByLabelText("Live power · optional"), { target: { value: "sensor.dryer_power" } });

  const pending = Promise.withResolvers<Response>();
  api.reply("GET", powerDevicesPath, () => pending.promise);
  fireEvent.click(dialog.getByRole("button", { name: "Power meter / smart plug" }));
  await dialog.findByRole("button", { name: "Power meter / smart plug", pressed: true });
  expect(dialog.queryByRole("list")).toBeNull();
  expect(dialog.queryByRole("combobox")).toBeNull();
  expect(dialog.queryByRole("searchbox")).toBeNull();
  pending.resolve(new Response(null, { status: 503 }));
  await dialog.findByRole("alert");
  expect(dialog.queryByRole("list")).toBeNull();
  expect(dialog.queryByRole("searchbox")).toBeNull();

  api.json(powerDevicesPath, { ...powerSource, devices: [{ ...plug, name: "Updated plug" }] });
  fireEvent.click(dialog.getByRole("button", { name: "Retry" }));
  fireEvent.click(await dialog.findByRole("button", { name: /^Updated plug/ }));
  await dialog.findByLabelText("Link to printer");
  expect(optionValues(dialog, "Live power · optional")).toEqual(["", "channel:2"]);
  expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Live power · optional" }).value).toBe("");
  expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: "Link to printer" }).value).toBe("");
});

test("a late climate discovery cannot replace a new power selection with the same display name", async () => {
  const api = connected();
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  api.reply("GET", devicesPath, ({ signal }) => {
    started.resolve(signal);
    return pending.promise;
  });
  const dialog = await addSensor(api);
  await dialog.findByRole("button", { name: /^Smart plug/ });
  fireEvent.click(dialog.getByRole("button", { name: "Place sensor" }));
  const signal = await started.promise;
  await dialog.findByRole("button", { name: "Place sensor", pressed: true });
  expect(dialog.queryByRole("list")).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "Power meter / smart plug" }));
  await dialog.findByRole("button", { name: /^Smart plug/ });
  expect(signal?.aborted).toBe(true);
  pending.resolve(Response.json({ ...source, devices: [meter] }));
  fireEvent.input(dialog.getByRole("searchbox"), { target: { value: "Bench" } });
  fireEvent.click(await dialog.findByRole("button", { name: /^Smart plug/ }));
  await dialog.findByLabelText("Link to printer");
  expect(optionValues(dialog, "Live power · optional")).toEqual(["", "channel:2"]);
});
