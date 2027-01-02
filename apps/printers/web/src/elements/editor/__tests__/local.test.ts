import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import {
  choose,
  cleanEditorFixtures,
  click,
  closed,
  deferred,
  enter,
  error,
  generic,
  local,
  moonraker,
  mount,
  prusa,
  status,
  submit,
  user,
} from "./fixture";

afterEach(cleanEditorFixtures);

const create = "POST /api/printers/";
const edit = `POST /api/printers/${local.id}`;

test("defaults to Moonraker automatic camera and posts the chosen illustrated model", async () => {
  const view = mount({ routes: { [create]: () => status(201) } });
  const camera = await view.screen.findByRole("radio", { name: "Automatic" });
  expect(camera).toHaveProperty("checked", true);
  expect(view.screen.queryByRole("textbox", { name: "Camera URL" })).toBeNull();
  await click(view, "Model", "combobox");
  const generic = await view.screen.findByRole("option", { name: "Generic Klipper Generic model" });
  expect(generic.querySelector("svg")?.getAttribute("data-drawing")).toBe("single");
  await click(view, /Generic Klipper/, "option");
  enter(view, "Printer name", "Bench");
  enter(view, "Address", "bench.invalid");
  enter(view, "Location (optional)", "Cage");
  expect(view.screen.getByLabelText("Location (optional)")).toHaveProperty("maxLength", 80);
  await submit(view, "Connect");
  await closed(view);
  expect(view.sent(create)).toEqual([
    {
      name: "Bench",
      address: "bench.invalid",
      location: "Cage",
      token: "",
      camera_source: "automatic",
      model: "generic",
    },
  ]);
});

test("announces the keyboard option, cancels with Escape and keeps focus on pick", async () => {
  const view = mount();
  const picker = await view.screen.findByRole("combobox", { name: "Model" });
  picker.focus();
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  await view.control.updateComplete;
  fireEvent.keyDown(picker, { key: "ArrowDown" });
  await view.control.updateComplete;
  expect(picker.getAttribute("aria-activedescendant")).toBe(
    view.screen.getByRole("option", { name: /Generic Klipper/ }).id,
  );
  fireEvent.keyDown(picker, { key: "Escape" });
  await view.control.updateComplete;
  expect(picker.getAttribute("aria-expanded")).toBe("false");
  await click(view, "Model", "combobox");
  expect(view.screen.getByRole("option", { name: /U1/ }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(picker, { key: "ArrowUp" });
  await view.control.updateComplete;
  fireEvent.keyDown(picker, { key: "Enter" });
  await view.control.updateComplete;
  expect(view.doc.activeElement).toBe(picker);
  await click(view, "Model", "combobox");
  expect(view.screen.getByRole("option", { name: /Generic Klipper/ }).getAttribute("aria-selected")).toBe("true");
  fireEvent.focusOut(picker, { relatedTarget: view.screen.getByLabelText("Printer name") });
  await view.control.updateComplete;
  expect(view.screen.queryByRole("listbox", { name: "Model" })).toBeNull();
});

test("models stand under their brands, the other printer set apart, and one brand needs no heading", async () => {
  const branded = [
    { ...moonraker, brand: "Qidi", title: "Q1 Pro", name: "Qidi Q1 Pro", id: "q1", description: "" },
    { ...moonraker, brand: "Snapmaker", title: "Snapmaker U1", id: "snapmaker-u1" },
    { ...moonraker, brand: "Voron", title: "Voron 0", id: "v0" },
    { ...generic, brand: null },
    { ...prusa, brand: "Prusa", title: "XL+" },
  ];
  const view = mount({ routes: { "GET /api/printer-models": () => Response.json(branded) } });
  const field = await view.screen.findByRole("combobox", { name: "Model" });
  expect(field.textContent?.trim()).toBe("Snapmaker U1");
  await click(view, "Model", "combobox");
  const list = view.screen.getByRole("listbox", { name: "Model" });
  expect(
    within(list)
      .getAllByRole("group")
      .map((group) => [group.firstElementChild?.textContent, within(group).getAllByRole("option").length]),
  ).toEqual([
    ["Qidi", 1],
    ["Snapmaker", 1],
    ["Voron", 1],
  ]);
  expect(within(list).getByRole("option", { name: "Q1 Pro" }).querySelector("small")).toBeNull();
  expect(list.lastElementChild?.previousElementSibling?.className).toBe("printers-editor-pick-rule");
  await click(view, "Printer type", "combobox");
  await click(view, /^Prusa CORE One/, "option");
  await click(view, "PrusaLink");
  await click(view, "Model", "combobox");
  const single = view.screen.getByRole("listbox", { name: "Model" });
  expect(within(single).queryByRole("group")).toBeNull();
  expect(within(single).getByRole("option", { name: /XL\+/ })).toBeDefined();
});

test("local types follow catalog order and changing type scopes the models and required key", async () => {
  const view = mount();
  await view.screen.findByRole("combobox", { name: "Model" });
  await click(view, "Printer type", "combobox");
  const list = within(view.screen.getByRole("listbox", { name: "Printer type" }));
  expect(list.getAllByRole("option").map((it) => it.getAttribute("aria-selected"))).toEqual(["true", "false", "false"]);
  expect(list.getAllByRole("option", { name: /^Prusa\b/ })).toHaveLength(1);
  await click(view, /Prusa CORE One/, "option");
  await click(view, "PrusaLink");
  expect(view.screen.getByLabelText("API key")).toHaveProperty("required", true);
  await click(view, "Model", "combobox");
  expect(view.screen.getByRole("option", { name: /Prusa XL/ }).getAttribute("aria-selected")).toBe("true");
  expect(view.screen.queryByRole("option", { name: /U1/ })).toBeNull();
});

test("Back from Prusa restores the previous printer type and unfinished form", async () => {
  const view = mount();
  await view.screen.findByRole("combobox", { name: "Model" });
  enter(view, "Printer name", "Bench");
  await choose(view, "Printer type", /^Prusa\b/);
  expect(view.screen.queryByRole("button", { name: "Connect" })).toBeNull();
  expect(view.screen.getByRole("button", { name: "Prusa Connect" })).toHaveProperty("disabled", false);
  await click(view, "Back");
  expect(view.screen.getByRole("textbox", { name: "Printer name" })).toHaveProperty("value", "Bench");
  await click(view, "Printer type", "combobox");
  expect(view.screen.getByRole("option", { name: /Moonraker/, selected: true })).toBeInstanceOf(HTMLElement);
});

test("a missing model catalog falls back after loading but never blocks a saved model", async () => {
  const catalog = deferred<Response>();
  const view = mount({
    mode: "edit",
    printer: local.id,
    routes: {
      [edit]: () => status(204),
      "GET /api/printer-models": () => catalog.promise,
    },
  });
  await view.screen.findByRole("heading", { name: "Edit printer" });
  expect(view.screen.queryByRole("combobox", { name: "Model" })).toBeNull();
  expect(view.screen.getByLabelText("Printer name")).toHaveProperty("value", "Workshop printer");
  expect(view.screen.getByLabelText("Address")).toHaveProperty("value", "printer.invalid");
  catalog.resolve(status(503));
  await submit(view, "Save changes");
  await closed(view);
  expect(view.sent(edit)).toEqual([
    { name: local.name, location: "Lab", address: local.address, token: "", model: "u1" },
  ]);
});

test("edit keeps a saved PrusaLink key by default and can stage or undo forgetting it", async () => {
  const view = mount({
    mode: "edit",
    printer: local.id,
    routes: {
      "GET /api/printers/": () => Response.json([{ ...local, model: prusa }]),
      [edit]: () => status(204),
    },
  });
  const key = await view.screen.findByLabelText("API key");
  expect(key).toHaveProperty("value", "");
  expect(key.getAttribute("aria-describedby")).not.toBeNull();
  expect(view.screen.queryByRole("combobox", { name: "Printer type" })).toBeNull();
  await click(view, "Forget the saved key");
  await click(view, "Keep it");
  await click(view, "Forget the saved key");
  await submit(view, "Save changes");
  await closed(view);
  expect(view.sent(edit)).toEqual([
    { name: local.name, location: "Lab", address: local.address, token: "", model: prusa.id, forget_token: true },
  ]);
});

test("refusals leave the add draft in place and another explicit Connect can recover", async () => {
  const pending = deferred<Response>();
  const view = mount({ routes: { [create]: () => pending.promise } });
  await view.screen.findByRole("combobox", { name: "Model" });
  enter(view, "Printer name", "Bench");
  enter(view, "Address", "bench.invalid");
  await submit(view, "Connect");
  expect(view.screen.getByRole("button", { name: "Checking the printer…" })).toHaveProperty("disabled", true);
  pending.resolve(Response.json({ error: "token_refused" }, { status: 422 }));
  await error(view, "keyRefused");
  expect(view.screen.getByLabelText("Address")).toHaveProperty("value", "bench.invalid");
  enter(view, "API key (optional)", "a-new-fixture-key");
  view.route(create, () => status(201));
  await submit(view, "Connect");
  await closed(view);
});

test("a removed printer closes edit with a fleet notice", async () => {
  const view = mount({ mode: "edit", printer: local.id, routes: { [edit]: () => status(404) } });
  await submit(view, "Save changes");
  await closed(view, { notice: "That printer was already removed." });
});

test("permission loss drops a draft and a late save cannot close a replacement editor", async () => {
  const pending = deferred<Response>();
  const view = mount({ mode: "edit", printer: local.id, routes: { [edit]: () => pending.promise } });
  await view.screen.findByRole("heading", { name: "Edit printer" });
  enter(view, "Printer name", "Draft");
  await submit(view, "Save changes");
  await waitFor(() => expect(view.sent(edit)).toHaveLength(1));
  view.runtime.setSession(user);
  await error(view, "admin_required");
  pending.resolve(status(204));
  await view.control.updateComplete;
  expect(view.closed).toEqual([]);
  expect(view.screen.queryByRole("textbox", { name: "Printer name" })).toBeNull();
});

test("Prusa Connect remains available when local models cannot be loaded", async () => {
  const pending = deferred<Response>();
  const view = mount({ routes: { "GET /api/printer-models": () => pending.promise } });
  await view.screen.findByRole("combobox", { name: "Printer type" });
  expect(view.screen.queryByRole("status")).toBeNull();
  pending.resolve(status(503));
  expect(await view.screen.findByRole("status")).toHaveProperty(
    "dataset",
    expect.objectContaining({ state: "models-unavailable" }),
  );
  await choose(view, "Printer type", /^Prusa\b/);
  expect(view.screen.getByRole("button", { name: "PrusaLink" })).toHaveProperty("disabled", true);
  await click(view, "Prusa Connect");
  expect(await view.screen.findByRole("heading", { name: "Prusa · Prusa Connect" })).toBeInstanceOf(HTMLElement);
});
