import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import {
  addSensor,
  button,
  climate,
  climatePath,
  connected,
  connectionPath,
  devicesPath,
  empty,
  field,
  noContent,
  plug,
  powerDevicesPath,
  powerPath,
  powerSource,
  source,
  weather,
} from "./fixtures";

const power = {
  printer_id: "printer-1",
  revision: "power-rev",
  device_id: plug.id,
  device_name: plug.name,
  entities: { power: "channel:2" },
};
const replyFailed = () => new Response(null, { status: 503 });

test("the one Sensors card links a printer reading without treating a meter as a plug switch", async () => {
  const api = connected();
  const { page } = api;
  const add = await addSensor(api);
  expect(page.getAllByRole("region", { name: "Sensors" })).toHaveLength(1);
  expect(add.getByRole("button", { name: "Power meter / smart plug", pressed: true })).toBeDefined();
  fireEvent.input(await add.findByLabelText("Search devices"), { target: { value: "Bench" } });
  fireEvent.click(await add.findByRole("button", { name: /^Smart plug/ }));
  const link = await add.findByRole("combobox", { name: "Link to printer" });
  const watts = add.getByRole("combobox", { name: "Live power · optional" });
  fireEvent.change(link, { target: { value: "printer-1" } });
  fireEvent.change(watts, { target: { value: "channel:2" } });
  const assignment = { ...powerSource, device_id: plug.id, device_name: plug.name, entities: { power: "channel:2" } };
  api.reply("PUT", `${powerPath}/printer-1`, () => {
    api.json(powerPath, { bindings: [power] });
    return Response.json(power);
  });
  await waitFor(() => expect(button(add.getByRole("button", { name: "Add sensor" })).disabled).toBe(false));
  fireEvent.click(add.getByRole("button", { name: "Add sensor" }));
  await page.findByRole("button", { name: "Edit Smart plug for Prism printer" });
  await waitFor(() => expect(page.queryByRole("dialog") === null).toBe(true));
  expect(api.requests.find(({ method }) => method === "PUT")?.body).toEqual(assignment);
  expect(api.requests.some(({ path }) => path === devicesPath)).toBe(false);
  expect(api.unmatched).toEqual([]);
});

test("Add cannot replace a printer's existing sensor; Edit changes the same revision", async () => {
  const api = connected();
  api.json(powerPath, { bindings: [power] });
  api.json(powerDevicesPath, {
    ...powerSource,
    devices: [
      {
        ...plug,
        name: "Renamed plug",
        entities: [...plug.entities, { id: "channel:3", name: "Energy", kind: "energy", state: "2", unit: "kWh" }],
      },
      {
        ...plug,
        id: "second-plug",
        name: "Another plug",
        entities: [{ id: "channel:4", name: "Watts", kind: "power", state: "13", unit: "W" }],
      },
    ],
  });
  const add = await addSensor(api);
  fireEvent.click(await add.findByRole("button", { name: /^Another plug/ }));
  const link = await add.findByRole("combobox", { name: "Link to printer" });
  expect(within(link).getByRole("option", { name: /Prism printer/ })).toHaveProperty("disabled", true);
  expect(button(add.getByRole("button", { name: "Add sensor" })).disabled).toBe(true);
  fireEvent.click(add.getByRole("button", { name: "Cancel" }));

  const opener = await api.page.findByRole("button", { name: "Edit Smart plug for Prism printer" });
  fireEvent.click(opener);
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  expect(edit.queryByRole("combobox", { name: "Link to printer" })).toBeNull();
  const watts = await edit.findByRole("combobox", { name: "Live power · optional" });
  expect(field(watts).value).toBe("channel:2");
  fireEvent.change(watts, { target: { value: "" } });
  const save = button(edit.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(save.disabled).toBe(true));
  fireEvent.change(edit.getByRole("combobox", { name: "Cumulative energy · optional" }), {
    target: { value: "channel:3" },
  });
  api.reply("PUT", `${powerPath}/${power.printer_id}`, () => {
    const updated = { ...power, revision: "updated", device_name: "Renamed plug", entities: { energy: "channel:3" } };
    api.json(powerPath, { bindings: [updated] });
    return Response.json(updated);
  });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.click(save);
  await waitFor(() => expect(api.page.queryByRole("dialog") === null).toBe(true));
  expect(api.requests.filter(({ method }) => method !== "GET")).toEqual([
    {
      method: "PUT",
      path: `${powerPath}/${power.printer_id}`,
      query: "?revision=power-rev",
      body: { ...powerSource, device_id: plug.id, device_name: "Renamed plug", entities: { energy: "channel:3" } },
    },
  ]);
  expect(api.doc.activeElement === opener).toBe(true);
});

test("Filament-only sensor editing uses the owning namespace, source generation, and conditional revision", async () => {
  const api = connected({ installed: [{ id: "filament", settingsSections: [] }], standaloneFilament: true });
  api.json(climatePath, { bindings: [climate] });
  const { page } = api;
  fireEvent.click(await page.findByRole("button", { name: "Edit Weather station for Shelf" }));
  const edit = within(await page.findByRole("dialog", { name: "Edit sensor" }));
  const humidity = await edit.findByRole("combobox", { name: "Humidity · optional" });
  expect(field(humidity).value).toBe("sensor.humidity");
  expect(edit.queryByRole("combobox", { name: "Live power · optional" }) === null).toBe(true);
  fireEvent.change(edit.getByRole("combobox", { name: "Temperature · optional" }), {
    target: { value: "sensor.temperature" },
  });
  const entities = { humidity: "sensor.humidity", temperature: "sensor.temperature" };
  await waitFor(() => expect(edit.getAllByRole("status")).toHaveLength(2));
  const updated = { ...climate, entities, revision: "next-climate-rev" };
  api.reply("PUT", `${climatePath}/SHELF`, () => {
    api.json(climatePath, { bindings: [updated] });
    return Response.json(updated);
  });
  fireEvent.click(edit.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(page.queryByRole("dialog") === null).toBe(true));
  expect(api.requests.find(({ method }) => method === "PUT")).toEqual({
    method: "PUT",
    path: `${climatePath}/SHELF`,
    query: "?revision=climate-rev",
    body: { ...source, device_id: weather.id, device_name: weather.name, entities },
  });
  expect(api.requests.some(({ path }) => path === powerPath || path === "/api/printers")).toBe(false);
});

test("a dormant climate link can be unlinked without configuration, but cannot be edited", async () => {
  const api = connected();
  api.json(connectionPath, empty);
  api.json(climatePath, { bindings: [climate] });
  const { page } = api;
  api.reply("DELETE", `${climatePath}/SHELF`, () => {
    api.json(climatePath, { bindings: [] });
    return noContent();
  });
  fireEvent.click(await page.findByRole("button", { name: "Remove Weather station from Shelf" }));
  const confirm = within(await page.findByRole("alertdialog", { name: "Remove sensor?" }));
  expect(page.queryByRole("button", { name: /^Edit Weather station/ }) === null).toBe(true);
  expect(api.requests.some(({ method }) => method === "DELETE")).toBe(false);
  fireEvent.click(confirm.getByRole("button", { name: "Remove sensor" }));
  await waitFor(() => expect(page.queryByRole("region", { name: "Sensors" }) === null).toBe(true));
  expect(api.requests.find(({ method }) => method === "DELETE")?.query).toBe("?revision=climate-rev");
  expect(api.requests.some(({ path }) => path === powerPath || path === `${connectionPath}/devices`)).toBe(false);
});

test("an old climate binding cannot be edited against a new source with the same device ID", async () => {
  const api = connected();
  api.json(climatePath, { bindings: [climate] });
  api.json(`${connectionPath}/devices`, { ...source, source_id: "generation-two", devices: [weather] });
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Weather station for Shelf" }));
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("different_source");
  expect(edit.queryByRole("button", { name: "Save changes" }) === null).toBe(true);
});

test("a legacy power link cannot be edited by matching a device name but can be removed by revision", async () => {
  const api = connected();
  const legacy = { ...power, revision: "old/1+2=", device_id: "plug", entities: { power: "sensor.watts" } };
  api.json(powerPath, { bindings: [legacy] });
  api.json(devicesPath, { ...source, devices: [{ ...weather, id: "plug", name: plug.name }] });
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Smart plug for Prism printer" }));
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("device_unavailable");
  expect(edit.queryByRole("button", { name: "Save changes" })).toBeNull();
  fireEvent.click(edit.getByRole("button", { name: "Cancel" }));
  api.reply("DELETE", `${powerPath}/printer-1`, () => {
    api.json(powerPath, { bindings: [] });
    return noContent();
  });
  const remove = "Remove Smart plug from Prism printer";
  fireEvent.click(await api.page.findByRole("button", { name: remove }));
  const confirm = within(await api.page.findByRole("alertdialog", { name: "Remove sensor?" }));
  fireEvent.click(confirm.getByRole("button", { name: "Remove sensor" }));
  await waitFor(() => expect(api.page.queryByRole("button", { name: remove }) === null).toBe(true));
  expect(api.requests.filter(({ method }) => method !== "GET")).toEqual([
    { method: "DELETE", path: `${powerPath}/printer-1`, query: "?revision=old%2F1%2B2%3D", body: null },
  ]);
});

test("a missing power channel blocks saving without displaying its opaque ID", async () => {
  const api = connected();
  api.json(powerPath, { bindings: [{ ...power, entities: { power: "channel:gone" } }] });
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Smart plug for Prism printer" }));
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  const watts = await edit.findByRole<HTMLSelectElement>("combobox", { name: "Live power · optional" });
  expect(watts.value).toBe("channel:gone");
  expect(watts.textContent).not.toContain("channel:gone"); // allow-text-assert: opaque channel IDs are never labels
  const save = button(edit.getByRole("button", { name: "Save changes" }));
  expect(save.disabled).toBe(true);
  fireEvent.change(watts, { target: { value: "channel:2" } });
  await waitFor(() => expect(save.disabled).toBe(false));
});

test("power cannot be saved when discovery lacks a source identity", async () => {
  const api = connected();
  api.json(powerDevicesPath, { ...powerSource, source_id: "", devices: [plug] });
  const add = await addSensor(api);
  fireEvent.click(await add.findByRole("button", { name: /^Smart plug/ }));
  fireEvent.change(await add.findByLabelText("Link to printer"), { target: { value: "printer-1" } });
  fireEvent.change(add.getByLabelText("Live power · optional"), { target: { value: "channel:2" } });
  await add.findByRole("alert");
  expect(button(add.getByRole("button", { name: "Add sensor" })).disabled).toBe(true);
});

test("a saved connection without either owner does not offer sensors or query an owner", async () => {
  const api = connected({ installed: [] });
  await api.page.findByRole("button", { name: "Test connection" });
  expect(api.page.queryByRole("region", { name: "Sensors" }) === null).toBe(true);
  expect(api.requests.map(({ path }) => path)).toEqual([connectionPath]);
});

test("leaving General suspends the sensor dialog and returning keeps its discovery search", async () => {
  const api = connected();
  const add = await addSensor(api);
  fireEvent.input(await add.findByLabelText("Search devices"), { target: { value: "Bench" } });
  const modal = api.page.getByRole("dialog", { name: "Find a Home Assistant device" });
  api.element.settings = { ...api.context, visible: false };
  await waitFor(() => expect(modal.hasAttribute("open")).toBe(false));
  api.element.settings = api.context;
  await waitFor(() => expect(modal.hasAttribute("open")).toBe(true));
  expect(field(add.getByLabelText("Search devices")).value).toBe("Bench");
});

test("a bad climate list does not block the printer list, and Retry can recover it", async () => {
  const api = connected();
  api.json(climatePath, { bindings: "unexpected" });
  api.json(powerPath, { bindings: [power] });
  const { page } = api;
  await page.findByRole("button", { name: "Edit Smart plug for Prism printer" });
  const retry = await page.findByRole("button", { name: "Retry climate sensors" });
  api.json(climatePath, { bindings: [climate] });
  fireEvent.click(retry);
  await page.findByRole("button", { name: "Edit Weather station for Shelf" });
  expect(page.queryByRole("alert") === null).toBe(true);
});

test("a transient climate startup error is retried and the saved link is displayed", async () => {
  const api = connected();
  api.reply("GET", climatePath, () => {
    api.json(climatePath, { bindings: [climate] });
    return replyFailed();
  });
  await api.page.findByRole("button", { name: "Edit Weather station for Shelf" });
  expect(api.page.queryByRole("alert") === null).toBe(true);
});

test("a discovery refusal can be retried; switching types discards the previous device and choices", async () => {
  const api = connected();
  api.reply("GET", powerDevicesPath, replyFailed);
  const add = await addSensor(api);
  await add.findByRole("alert");
  api.json(powerDevicesPath, { ...powerSource, devices: [plug] });
  fireEvent.click(add.getByRole("button", { name: "Retry" }));
  fireEvent.click(await add.findByRole("button", { name: /^Smart plug/ }));
  await add.findByRole("combobox", { name: "Link to printer" });
  fireEvent.click(add.getByRole("button", { name: "Change device" }));
  await add.findByLabelText("Search devices");
  fireEvent.click(add.getByRole("button", { name: "Place sensor" }));
  fireEvent.click(await add.findByRole("button", { name: /^Weather station/ }));
  const place = await add.findByRole("combobox", { name: "Link to place" });
  expect(field(place).value).toBe("");
  expect(add.queryByRole("combobox", { name: "Plug state · optional" }) === null).toBe(true);
  expect(button(add.getByRole("button", { name: "Add sensor" })).disabled).toBe(true);
});

async function choosePower(add: ReturnType<typeof within>) {
  const printer = await add.findByRole("combobox", { name: "Link to printer" });
  const watts = add.getByRole("combobox", { name: "Live power · optional" });
  fireEvent.change(printer, { target: { value: "printer-1" } });
  fireEvent.change(watts, { target: { value: "channel:2" } });
  await waitFor(() => expect(button(add.getByRole("button", { name: "Add sensor" })).disabled).toBe(false));
}

test("a changed provider restarts discovery instead of keeping a device from the previous source", async () => {
  const api = connected();
  const add = await addSensor(api);
  fireEvent.click(await add.findByRole("button", { name: /^Smart plug/ }));
  await choosePower(add);
  const next = { ...powerSource, source_id: "provider:7/rev+3=gen:2" };
  api.reply("PUT", `${powerPath}/${power.printer_id}`, () => {
    api.json(powerDevicesPath, { ...next, devices: [{ ...plug, id: "new", name: "Other plug" }] });
    return Response.json({ code: "home_assistant_source_changed", error: "Choose a device again." }, { status: 409 });
  });
  fireEvent.click(add.getByRole("button", { name: "Add sensor" }));
  await add.findByRole("alert");
  await add.findByRole("button", { name: /^Other plug/ });
  expect(add.queryByRole("button", { name: /^Smart plug/ }) === null).toBe(true);
  expect(field(add.getByLabelText("Search devices")).value).toBe("");
  fireEvent.click(add.getByRole("button", { name: /^Other plug/ }));
  expect(field(await add.findByLabelText("Live power · optional")).value).toBe("");
  await choosePower(add);
  const linked = { ...power, device_id: "new", device_name: "Other plug" };
  api.reply("PUT", `${powerPath}/${power.printer_id}`, () => {
    api.json(powerPath, { bindings: [linked] });
    return Response.json(linked);
  });
  fireEvent.click(add.getByRole("button", { name: "Add sensor" }));
  await api.page.findByRole("button", { name: "Edit Other plug for Prism printer" });
  expect(api.requests.filter(({ method }) => method === "PUT").at(-1)?.body).toEqual({
    ...next,
    device_id: "new",
    device_name: "Other plug",
    entities: { power: "channel:2" },
  });
});

test("an ordinary assignment conflict keeps the chosen reading and prevents overwriting the new binding", async () => {
  const api = connected();
  const add = await addSensor(api);
  fireEvent.click(await add.findByRole("button", { name: /^Smart plug/ }));
  await choosePower(add);
  api.reply("PUT", `${powerPath}/${power.printer_id}`, () => {
    api.json(powerPath, { bindings: [{ ...power, device_id: "other", entities: { energy: "channel:3" } }] });
    return Response.json({ error: "This printer already has a sensor." }, { status: 409 });
  });
  fireEvent.click(add.getByRole("button", { name: "Add sensor" }));
  await add.findByRole("alert");
  expect(field(add.getByRole("combobox", { name: "Live power · optional" })).value).toBe("channel:2");
  expect(button(add.getByRole("button", { name: "Add sensor" })).disabled).toBe(true);
});

test("after a conflicting removal, the replacement remains and its revision must be confirmed separately", async () => {
  const api = connected();
  api.json(powerPath, { bindings: [power] });
  api.reply("DELETE", `${powerPath}/${power.printer_id}`, () => {
    api.json(powerPath, { bindings: [{ ...power, revision: "replacement", device_name: "Replacement plug" }] });
    return Response.json({ error: "This sensor binding changed." }, { status: 409 });
  });
  fireEvent.click(await api.page.findByRole("button", { name: "Remove Smart plug from Prism printer" }));
  const confirm = within(await api.page.findByRole("alertdialog", { name: "Remove sensor?" }));
  fireEvent.click(confirm.getByRole("button", { name: "Remove sensor" }));
  await api.page.findByRole("button", { name: "Remove Replacement plug from Prism printer" });
  await waitFor(() => expect(api.page.queryByRole("alertdialog") === null).toBe(true));
  expect(api.requests.filter(({ method }) => method === "DELETE").map(({ query }) => query)).toEqual([
    "?revision=power-rev",
  ]);
});

test("a saved entity missing from otherwise compatible discovery must be replaced or cleared", async () => {
  const api = connected();
  api.json(climatePath, { bindings: [{ ...climate, entities: { humidity: "sensor.old" } }] });
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Weather station for Shelf" }));
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  const humidity = await edit.findByRole("combobox", { name: "Humidity · optional" });
  expect(field(humidity).value).toBe("sensor.old");
  expect(button(edit.getByRole("button", { name: "Save changes" })).disabled).toBe(true);
  fireEvent.change(humidity, { target: { value: "sensor.humidity" } });
  await waitFor(() => expect(button(edit.getByRole("button", { name: "Save changes" })).disabled).toBe(false));
});

test("editing preserves the saved link when the device is missing, but retries discovery on request", async () => {
  const api = connected();
  api.json(climatePath, { bindings: [climate] });
  api.json(devicesPath, { ...source, devices: [] });
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Weather station for Shelf" }));
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  expect((await edit.findByRole("alert")).getAttribute("data-error")).toBe("device_unavailable");
  api.json(devicesPath, { ...source, devices: [weather] });
  fireEvent.click(edit.getByRole("button", { name: "Retry" }));
  expect(button(await edit.findByRole("button", { name: "Save changes" })).disabled).toBe(false);
});

test("when a saved link's destination cannot be read, retry restores the assignment without changing the link", async () => {
  const api = connected();
  api.json(climatePath, { bindings: [climate] });
  const placesPath = "/api/filament/places";
  api.reply("GET", placesPath, replyFailed);
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Weather station for Place SHELF" }));
  const edit = within(await api.page.findByRole("dialog", { name: "Edit sensor" }));
  await edit.findByRole("alert");
  expect(button(edit.getByRole("button", { name: "Save changes" })).disabled).toBe(true);
  api.json(placesPath, { places: [{ code: "SHELF", name: "Shelf", kind: "shelf" }] });
  fireEvent.click(edit.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(button(edit.getByRole("button", { name: "Save changes" })).disabled).toBe(false));
});

test("removing the Filament owner closes its sensor editor but keeps the printer settings usable", async () => {
  const api = connected();
  api.json(climatePath, { bindings: [climate] });
  api.json(powerPath, { bindings: [power] });
  fireEvent.click(await api.page.findByRole("button", { name: "Edit Weather station for Shelf" }));
  await api.page.findByRole("dialog", { name: "Edit sensor" });
  api.element.settings = { ...api.context, installed: [{ id: "printers", settingsSections: [] }] };
  await waitFor(() => expect(api.page.queryByRole("dialog") === null).toBe(true));
  expect(api.page.queryByRole("button", { name: "Edit Weather station for Shelf" }) === null).toBe(true);
  expect(button(api.page.getByRole("button", { name: "Edit Smart plug for Prism printer" })).disabled).toBe(false);
});
