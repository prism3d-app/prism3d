import { expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { fixture, member, settle, status } from "../../../settings/__tests__/fixture";
import { element } from "../settings";

const id = "67156da3-620e-499c-889b-8359d95ddd16";
const binding = "1896056c-abd2-4660-9835-8a297c78f4b4";
const revision = "b5edb786-8bb1-4059-a89d-d190d224e35b";
const target = { id: binding, revision };
const recipient = { ...target, name: "Bench alerts", provider: "ntfy", enabled: true, needs_relink: false };
const meter = { name: "Watt meter", binding, source_revision: revision, fresh: false };
const power = { id, name: "Bench", meter, policy: null };
const config = {
  binding,
  source_revision: revision,
  threshold: 252,
  destinations: [target],
  message: "{printer} drew {watts} W.",
};
const policy = { ...config, enabled: true, printer_id: id, revision };
const read = "GET /api/printers/power-alerts";
const write = `PUT /api/printers/power-alerts/${id}`;
const destinations = "GET /api/settings/notifications";

function mount(routes: Parameters<typeof fixture>[2] = {}, input?: Parameters<typeof fixture>[3]) {
  return fixture(
    "printers-settings",
    element,
    {
      [read]: () => Response.json([power]),
      [destinations]: () => Response.json({ destinations: [recipient] }),
      ...routes,
    },
    input,
  );
}

type View = ReturnType<typeof mount>;

async function start(view: View) {
  fireEvent.click(await view.screen.findByRole("button", { name: "Edit power alert for Bench" }));
}

function button(view: View, name: string) {
  return view.screen.getByRole<HTMLButtonElement>("button", { name });
}

function threshold(view: View, value: string) {
  fireEvent.input(view.screen.getByRole("spinbutton", { name: "Above (W)" }), { target: { value } });
}

async function configure(view: View) {
  await start(view);
  fireEvent.click(view.screen.getByRole("switch", { name: "Power alerts" }));
  fireEvent.click(await view.screen.findByRole("button", { name: "Select Watt meter" }));
  await waitFor(() => view.screen.getByRole("spinbutton", { name: "Above (W)" }));
  threshold(view, "252");
  fireEvent.click(await view.screen.findByRole("checkbox", { name: "Bench alerts" }));
  await waitFor(() => expect(button(view, "Review").disabled).toBe(false));
}

test("review requires current explicit choices and the message draft does not write or send", async () => {
  const view = mount();
  await configure(view);
  fireEvent.click(button(view, "Edit message"));
  const input = await view.screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
  expect(input.value).toBe("{printer} is using {watts} W.");
  fireEvent.input(input, { target: { value: "{watts}{watts}" } });
  await waitFor(() => expect(button(view, "Preview").disabled).toBe(true));
  fireEvent.click(button(view, "Cancel"));
  fireEvent.click(await view.screen.findByRole("button", { name: "Edit message" }));
  expect((await view.screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" })).value).toBe(
    "{printer} is using {watts} W.",
  );
  fireEvent.input(view.screen.getByRole("textbox", { name: "Message" }), { target: { value: config.message } });
  fireEvent.click(await view.screen.findByRole("button", { name: "Preview" }));
  expect(await view.screen.findByText("Bench drew 268 W.")).not.toBeNull();
  fireEvent.keyDown(view.screen.getByRole("region", { name: "Preview only" }), { key: "Escape" });
  expect((await view.screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Message" })).value).toBe(
    config.message,
  );
  fireEvent.click(button(view, "Preview"));
  fireEvent.click(await view.screen.findByRole("button", { name: "Edit" }));
  await view.screen.findByRole("textbox", { name: "Message" });
  fireEvent.click(button(view, "Preview"));
  fireEvent.click(await view.screen.findByRole("button", { name: "Apply to draft" }));
  fireEvent.click(await view.screen.findByRole("button", { name: "Review" }));
  expect(await view.screen.findByText("Above 252 W · Watt meter")).not.toBeNull();
  expect(view.sent(write)).toEqual([]);
  const card = view.screen.getByRole("region", { name: "Review power alert" });
  const entries: unknown[] = [];
  card.addEventListener("learn-more", (event) => {
    if (event instanceof CustomEvent) entries.push(event.detail);
  });
  fireEvent.click(within(card).getByRole("button", { name: "Learn more" }));
  expect(entries).toEqual(["printers.power-alerts"]);
  view.route(write, () => {
    view.route(read, () => Response.json([{ ...power, policy }]));
    return Response.json(policy);
  });
  fireEvent.click(button(view, "Save alert"));
  expect(await view.screen.findByText("Power alert saved.")).not.toBeNull();
  expect(view.sent(write)).toEqual([{ revision: null, configuration: config }]);
  expect(await view.screen.findByText("Above 252 W · Waiting for fresh measured watts")).not.toBeNull();
  expect(view.calls.filter(({ target }) => target.startsWith("POST "))).toEqual([]);
});

test("an unavailable revision can be deselected without selecting the replacement for you", async () => {
  const replacement = { ...recipient, revision: id };
  const view = mount({
    [read]: () => Response.json([{ ...power, meter: { ...meter, binding: id }, policy }]),
    [destinations]: () => Response.json({ destinations: [replacement] }),
  });
  expect(await view.screen.findByText("Paused · Review the current watt meter")).not.toBeNull();
  await start(view);
  await waitFor(() => expect(button(view, "Review").disabled).toBe(true));
  fireEvent.click(button(view, "Select Watt meter"));
  const box = await view.screen.findByRole<HTMLInputElement>("checkbox", { name: "Bench alerts" });
  expect(box.disabled).toBe(true);
  expect(box.checked).toBe(false);
  fireEvent.click(button(view, "Deselect Bench alerts"));
  await waitFor(() => expect(box.disabled).toBe(false));
  expect(box.checked).toBe(false);
  fireEvent.click(box);
  await waitFor(() => expect(button(view, "Review").disabled).toBe(false));
  fireEvent.click(button(view, "Cancel"));
  expect(await view.screen.findByText("Paused · Review the current watt meter")).not.toBeNull();
  expect(view.sent(write)).toEqual([]);
});

test("a disabled alert can be saved even if meter and destinations are unavailable", async () => {
  const view = mount({
    [read]: () => Response.json([{ ...power, meter: { ...meter, source_revision: null }, policy }]),
    [destinations]: () => status(503),
  });
  expect(await view.screen.findByText("Waiting for the watt meter")).not.toBeNull();
  await start(view);
  expect(await view.screen.findByText("The watt meter is unavailable.", { exact: false })).not.toBeNull();
  fireEvent.click(await view.screen.findByRole("button", { name: "Reload destinations" }));
  fireEvent.click(view.screen.getByRole("switch", { name: "Power alerts" }));
  await waitFor(() => expect(button(view, "Review").disabled).toBe(false));
  fireEvent.click(button(view, "Review"));
  expect(await view.screen.findByText("Turn off this printer’s power alert.")).not.toBeNull();
  view.route(write, () => {
    const disabled = { ...policy, revision: id, enabled: false };
    view.route(read, () => Response.json([{ ...power, meter: null, policy: disabled }]));
    return Response.json(disabled);
  });
  fireEvent.click(button(view, "Save alert"));
  expect(await view.screen.findByText("Power alert saved.")).not.toBeNull();
  expect(view.sent(write)).toEqual([{ revision, configuration: null }]);
});

test("a Member never reads either power policy or Admin destination data", async () => {
  const view = mount({}, { session: member });
  await settle();
  expect(view.sent(read)).toEqual([]);
  expect(view.sent(destinations)).toEqual([]);
  expect(view.screen.queryByRole("region", { name: "Printer power alerts" })).toBeNull();
});

test("omitted capabilities are hidden; no installed meter cannot be selected", async () => {
  const absent = mount({ [read]: () => status(404) });
  await settle();
  expect(absent.screen.queryByRole("region", { name: "Printer power alerts" })).toBeNull();
  const empty = mount({ [read]: () => Response.json([]) });
  expect(
    await empty.screen.findByText("Add a printer and assign a watt meter before setting up an alert."),
  ).not.toBeNull();
  const unknown = mount({ [read]: () => Response.json([{ ...power, meter: null }]) });
  expect(await unknown.screen.findByText("No assigned watt meter")).not.toBeNull();
  expect(button(unknown, "Edit power alert for Bench").disabled).toBe(true);
});

for (const [code, outcome] of [
  [409, "changed"],
  [503, "Could not confirm"],
  [422, "Check the threshold"],
] as const) {
  test(`the editor explains a ${code} save outcome without retrying it`, async () => {
    const view = mount({ [write]: () => status(code) });
    await configure(view);
    fireEvent.click(button(view, "Review"));
    fireEvent.click(await view.screen.findByRole("button", { name: "Save alert" }));
    expect(await view.screen.findByText(outcome, { exact: false })).not.toBeNull();
    expect(view.sent(write)).toHaveLength(1);
    if (code === 422) {
      fireEvent.click(button(view, "Edit"));
      expect(await view.screen.findByRole("spinbutton", { name: "Above (W)" })).not.toBeNull();
    } else {
      fireEvent.click(button(view, "Reload power alerts"));
      expect(await view.screen.findByRole("button", { name: "Edit power alert for Bench" })).not.toBeNull();
    }
    expect(view.sent(write)).toHaveLength(1);
  });
}

test("revocation removes the editor while an obsolete save is pending", async () => {
  const view = mount();
  const gate = Promise.withResolvers<Response>();
  view.route(write, () => gate.promise);
  await configure(view);
  fireEvent.click(button(view, "Review"));
  fireEvent.click(await view.screen.findByRole("button", { name: "Save alert" }));
  expect(await view.screen.findByText("Saving power alert…")).not.toBeNull();
  view.runtime.setSession(member);
  view.element.settings = { ...view.settings, session: member };
  gate.resolve(Response.json(policy));
  await settle();
  expect(view.screen.queryByRole("region", { name: "Review power alert" })).toBeNull();
  expect(view.screen.queryByText("Power alert saved.")).toBeNull();
});

test("a destination permission refusal clears the draft instead of treating the list as empty", async () => {
  const view = mount({ [destinations]: () => status(403) });
  await start(view);
  fireEvent.click(view.screen.getByRole("switch", { name: "Power alerts" }));
  await waitFor(() => expect(view.screen.queryByRole("region", { name: "Printer power alerts" })).toBeNull());
  expect(view.sent(write)).toEqual([]);
});

test("a revoked save clears the editor and an unreadable success demands reload", async () => {
  for (const denied of [true, false]) {
    const view = mount({ [write]: () => (denied ? status(403) : Response.json(null)) });
    await configure(view);
    fireEvent.click(button(view, "Review"));
    fireEvent.keyDown(await view.screen.findByRole("region", { name: "Review power alert" }), { key: "Escape" });
    fireEvent.click(await view.screen.findByRole("button", { name: "Review" }));
    fireEvent.click(await view.screen.findByRole("button", { name: "Save alert" }));
    if (denied) {
      await waitFor(() => expect(view.screen.queryByRole("region", { name: "Review power alert" })).toBeNull());
    } else {
      expect(await view.screen.findByText("Could not confirm the save.", { exact: false })).not.toBeNull();
    }
    expect(view.sent(write)).toHaveLength(1);
    expect(view.screen.queryByText("Power alert saved.")).toBeNull();
  }
});

test("bad read data cannot enable or replace an alert", async () => {
  for (const data of [
    null,
    [null],
    [{ ...power, meter: {} }],
    [{ ...power, policy: {} }],
    [{ ...power, policy: { ...policy, printer_id: binding } }],
    [{ ...power, policy: { ...policy, destinations: [] } }],
  ]) {
    const view = mount({ [read]: () => Response.json(data) });
    expect(await view.screen.findByText("Could not read printer power alerts.")).not.toBeNull();
    expect(view.screen.queryByRole("button", { name: "Save alert" })).toBeNull();
  }
});
