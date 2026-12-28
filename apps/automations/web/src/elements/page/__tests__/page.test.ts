import { afterEach, expect, test } from "bun:test";
import { BrowserRuntime, type Session } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { userEvent } from "@testing-library/user-event";
import { fakeApi, resetFakeApi } from "../../../../../../../shared/web/__tests__/fake-api";
import type { Entry, Evaluation, Rule } from "../../../contract";
import { element } from "../page";
import {
  choices,
  combined,
  entry,
  highPower,
  history,
  id,
  machine,
  measured,
  notify,
  passed,
  revision,
  run,
  shelf,
} from "./fixtures";

customElements.define("automations-page", element);
afterEach(resetFakeApi);
const path = "/api/automations/editor";
const route = `POST ${path}`;
const admin: Session = { epoch: 1, access: { role: "admin", profile: "A", version: 1 } };
const populated = { List: { choices, rules: [entry] } };
const empty = { List: { choices, rules: [] } };

function open(session: Session | null = admin, enabled = true) {
  const page = new element();
  const runtime = new BrowserRuntime({ installed: [{ id: "automations", apiBase: "/api/automations/" }] });
  runtime.setSession(session);
  page.runtime = runtime;
  page.editor = enabled;
  document.body.append(page);
  return { page, runtime };
}

const find = (name: string | RegExp) => screen.findByRole<HTMLButtonElement>("button", { name });
async function click(name: string | RegExp) {
  fireEvent.click(await find(name));
}
function input(name: string, value: string) {
  fireEvent.input(screen.getByLabelText(name), { target: { value } });
}
async function alert(code: string) {
  await waitFor(() => expect(screen.getByRole("alert").dataset["error"]).toBe(code));
}

async function validate(api: ReturnType<typeof fakeApi>) {
  api.route(route, { body: "Valid" });
  await click("Validate");
  await find("Preview");
}

test("unregistered service is not probed or mistaken for an empty list", async () => {
  const api = fakeApi();
  open(admin, false);
  await alert("Unregistered");
  expect(api.sent("POST", path)).toEqual([]);
});

test("a User, sign-out and later Admin cannot inherit a draft", async () => {
  const api = fakeApi({ [route]: { body: populated } });
  const { runtime } = open({ epoch: 0, access: { role: "user", profile: "reader", version: 0, printer_ids: [] } });
  await alert("Forbidden");
  expect(api.sent("POST", path)).toEqual([]);
  runtime.setSession(admin);
  await click(/Drying complete/);
  await click("Edit");
  input("Automation name", "Private draft");
  runtime.setSession(null);
  await alert("Forbidden");
  expect(screen.queryByRole("textbox")).toBeNull();
  runtime.setSession({ ...admin, epoch: 2 });
  await find(/Drying complete/);
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("malformed or lost answers expose no untrusted text, retry restores the empty state", async () => {
  const api = fakeApi({ [route]: { body: { error: "private payload" } } });
  const { page } = open();
  await alert("Unavailable");
  expect(page.textContent).not.toContain("private payload"); // allow-text-assert: untrusted response must be absent.
  api.route(route, () => Promise.reject(new Error("lost")));
  await click("Try again");
  await alert("Unavailable");
  api.route(route, { body: empty });
  await click("Try again");
  await find("New automation");
  expect(screen.getByRole("status").dataset["state"]).toBe("empty");
});

test("one drying trigger, independent condition and configured destination survive review and save disabled", async () => {
  const api = fakeApi({ [route]: { body: empty } });
  const { page } = open();
  await click("New automation");
  await click(/Sunlu/);
  expect((await find("Review automation")).disabled).toBe(true);
  input("Automation name", "Shelf check");
  await click(/Condition/);
  await click(/Dry storage/);
  input("Above (%)", "30");
  await click(/Notify/);
  await click(/Workshop alerts/);
  await click("Review automation");
  await validate(api);
  api.route(route, { body: { Preview: [passed] } });
  await click("Preview");
  await waitFor(() => expect(page.querySelector("data")?.value).toBe("42"));
  expect(Array.from(page.querySelectorAll("time"), (time) => time.dateTime)).toEqual([passed.fact.at, measured.at]);
  const draft = { name: "Shelf check", rule: combined, expected: null, id: expect.any(String) };
  expect(api.sent("POST", path).map(({ body }) => body)).toEqual(["List", { Validate: draft }, { Preview: draft }]);
  api.route(route, ({ body }) => ({ body: body === "List" ? populated : "Changed" }));
  await click("Save disabled");
  await find(/Drying complete/);
  expect(api.sent("POST", path)[3]?.body).toEqual({ Save: draft });
});

test("Cancel from each picker restores the edited identity and unsaved fields", async () => {
  const api = fakeApi({ [route]: { body: populated } });
  open();
  await click(/Drying complete/);
  await click("Edit");
  const name = screen.getByRole<HTMLInputElement>("textbox");
  const user = userEvent.setup();
  await user.clear(name);
  await user.type(name, "Shelf");
  input("Above (%)", "32");
  for (const picker of [/Notify/, /Condition/, /When/]) {
    await click(picker);
    await click("Cancel");
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("Shelf");
    expect(screen.getByRole<HTMLInputElement>("spinbutton").value).toBe("32");
  }
  await click("Review changes");
  await click("Edit");
  await click("Review changes");
  await validate(api);
  api.route(route, { body: { Preview: [] } });
  await click("Preview");
  await waitFor(() =>
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save disabled" }).disabled).toBe(false),
  );
  const rule = { ...combined, condition: { ...shelf, above: 32 } };
  expect(api.sent("POST", path).at(-1)?.body).toEqual({ Preview: { id, expected: revision, name: "Shelf", rule } });
  api.route(route, { status: 409, body: { code: "Conflict" } });
  await click("Save disabled");
  await alert("Conflict");
});

test("a sustained meter reading is independent of drying and cannot test its own binding", async () => {
  const api = fakeApi({ [route]: { body: empty } });
  open();
  await click("New automation");
  await click(/Bench meter/);
  input("Automation name", "High power");
  await Promise.resolve();
  input("Above (W)", "50");
  await Promise.resolve();
  input("For at least (minutes)", "5");
  await click(/Notify/);
  await click(/Workshop alerts/);
  await click(/Condition/);
  expect(screen.queryByRole("button", { name: /Bench meter/ })).toBeNull();
  await click("No condition");
  await click("Review automation");
  await validate(api);
  api.route(route, { status: 422, body: { code: "Insufficient" } });
  await click("Preview");
  await alert("Insufficient");
  expect((await find("Save disabled")).disabled).toBe(true);
  expect(api.sent("POST", path).at(-1)?.body).toEqual({
    Preview: { id: expect.any(String), expected: null, name: "High power", rule: highPower },
  });
  await click("Edit");
  input("For at least (minutes)", "-1");
  expect((await find("Review automation")).disabled).toBe(true);
  await click("Cancel");
  await find("New automation");
});

for (const [minutes, secs, nanos] of [
  [2.05, 123, 0],
  [0.125, 7, 500000000],
] as const) {
  test(`${minutes} minutes is a normalized duration at validation`, async () => {
    const api = fakeApi({ [route]: { body: empty } });
    open();
    await click("New automation");
    await click(/Bench meter/);
    await click(/Notify/);
    await click(/Workshop alerts/);
    input("For at least (minutes)", String(minutes));
    expect((await find("Review automation")).disabled).toBe(false);
    await click("Review automation");
    await validate(api);
    expect(api.sent("POST", path).at(-1)?.body).toMatchObject({
      Validate: { rule: { trigger: { Reading: { threshold: { sustained: { secs, nanos } } } } } },
    });
  });
}

test("humidity accepts only 0 to 100 inclusive, without restricting other metrics", async () => {
  fakeApi({ [route]: { body: populated } });
  open();
  await click(/Drying complete/);
  await click("Edit");
  const field = screen.getByRole<HTMLInputElement>("spinbutton");
  expect([field.min, field.max]).toEqual(["0", "100"]);
  for (const value of [-1, 0, 100, 101]) {
    input("Above (%)", String(value));
    expect((await find("Review changes")).disabled).toBe(value < 0 || value > 100);
  }
  await click(/Condition/);
  await click(/Bench meter/);
  input("Above (W)", "-5");
  expect((await find("Review changes")).disabled).toBe(false);
});

test("a job trigger supplies the selected machine and outcome, not browser evidence", async () => {
  const api = fakeApi({ [route]: { body: populated } });
  open();
  await click(/Drying complete/);
  await click("Edit");
  await click(/When/);
  await click(/Atlas/);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "Failed" } });
  await click("Review changes");
  await validate(api);
  api.route(route, { status: 403 });
  await click("Preview");
  await alert("Forbidden");
  const rule = { ...combined, trigger: { Job: { machine, outcome: "Failed" } } };
  expect(api.sent("POST", path).at(-1)?.body).toEqual({ Preview: { id, expected: revision, name: entry.name, rule } });
  expect(screen.queryByRole("button")).toBeNull();
});

test("missing registration is not a skip; saving the same ID disabled still rechecks authorization", async () => {
  const api = fakeApi({ [route]: { body: populated } });
  const { page } = open();
  await click(/Drying complete/);
  await click("Edit");
  await click("Review changes");
  await validate(api);
  api.route(route, { body: "PreviewUnavailable" });
  await click("Preview");
  await waitFor(() => expect(screen.getByRole("status").dataset["state"]).toBe("unregistered"));
  expect(page.querySelectorAll("time, data, [data-decision]")).toHaveLength(0);
  api.route(route, { status: 403 });
  await click("Save disabled");
  await alert("Forbidden");
  expect(api.sent("POST", path).at(-1)?.body).toEqual({
    Save: { id, expected: revision, name: entry.name, rule: combined },
  });
});

for (const kind of ["Enable", "Disable", "Delete"]) {
  test(`${kind} requires confirmation against the inspected revision`, async () => {
    const rule: Rule = { ...combined, mode: kind === "Enable" ? "Disabled" : "Enabled" };
    const current = { ...entry, status: { ...entry.status, rule } };
    const api = fakeApi({ [route]: { body: { List: { choices, rules: [current] } } } });
    const { page } = open();
    await click(/Drying complete/);
    await click("Back");
    await click(/Drying complete/);
    await click(kind);
    await click("Cancel");
    await click(kind);
    api.route(route, ({ body }) => ({ body: body === "List" ? empty : "Changed" }));
    await click(`${kind} automation`);
    await find("New automation");
    const version = { id, expected: revision };
    const sent =
      kind === "Delete"
        ? { Delete: version }
        : { SetMode: { ...version, mode: kind === "Enable" ? "Enabled" : "Disabled" } };
    expect(api.sent("POST", path).map(({ body }) => body)).toEqual(["List", sent, "List"]);
    if (kind === "Delete")
      expect(page.querySelector('[data-result="deleted"]')?.textContent?.trim().length).toBeGreaterThan(0);
  });
}

test("a replacement destination never inherits a prior selection and missing inputs remain explicit", async () => {
  const replacements = [{ label: "New", value: { ...notify, revision: id }, problem: null }];
  fakeApi({ [route]: { body: { List: { choices: { ...choices, destinations: replacements }, rules: [entry] } } } });
  open();
  await alert("Missing");
  await click(/Drying complete/);
  expect((await find("Enable")).disabled).toBe(true);
  await click("Edit");
  expect((await find("Review changes")).disabled).toBe(true);
  await click(/Notify/);
  await click(/New/);
  expect((await find("Review changes")).disabled).toBe(false);
});

test("revoked automation access differs from loss of viewer permission", async () => {
  const stopped: Entry = { ...entry, status: { ...entry.status, problem: "Revoked" } };
  const api = fakeApi({ [route]: { body: { List: { choices, rules: [stopped] } } } });
  const { page } = open();
  await alert("Revoked");
  await click(/Drying complete/);
  await alert("Revoked");
  api.route(route, { status: 403 });
  await click("Run history");
  await alert("Forbidden");
  expect(page.querySelector("time")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

test("rechecking history after an outage distinguishes decisions, deliveries and restricted evidence", async () => {
  const api = fakeApi({ [route]: { body: populated } });
  const { page } = open();
  await find("New automation");
  api.route(route, { status: 503 });
  await click("Run history");
  await alert("Unavailable");
  api.route(route, { body: { History: history } });
  await click("Try again");
  await click(/Drying complete/);
  await find("Back to history");
  expect(page.querySelector("[data-delivery]")?.getAttribute("data-delivery")).toBe("Delivered");
  await click("Back to history");
  await click(/High power/);
  await find("Back to history");
  expect(page.querySelector("[data-decision]")?.getAttribute("data-decision")).toBe("Interrupted");
  fireEvent.keyDown(await find("Back to history"), { key: "Escape" });
  await click(/Restricted/);
  await alert("Restricted");
  expect(page.querySelectorAll("time, data")).toHaveLength(0);
  await click("Automations");
  await find("New automation");
});

for (const outcome of ["Failed", "Uncertain"]) {
  test(`a fired automation reports ${outcome} separately from the successful condition`, async () => {
    const api = fakeApi({ [route]: { body: populated } });
    const { page } = open();
    await find("New automation");
    const result = { ...run, delivery: { outcome } };
    api.route(route, { body: { History: [{ Visible: { name: "Dryer", run: result } }] } });
    await click("Run history");
    await click(/Dryer/);
    await find("Back to history");
    expect(page.querySelector("[data-decision]")?.getAttribute("data-decision")).toBe("Notify");
    expect(page.querySelector("[data-result]")?.getAttribute("data-result")).toBe("Passed");
    expect(page.querySelector("[data-delivery]")?.getAttribute("data-delivery")).toBe(outcome);
  });
}

test("leaving before preview returns cancels the read and keeps the draft", async () => {
  const api = fakeApi({ [route]: { body: populated } });
  open();
  await click(/Drying complete/);
  await click("Edit");
  await click("Review changes");
  await validate(api);
  const pending = Promise.withResolvers<AbortSignal>();
  api.route(route, (_, init) => {
    if (init?.signal) pending.resolve(init.signal);
    return new Promise(() => {});
  });
  await click("Preview");
  const signal = await pending.promise;
  fireEvent.keyDown(await find("Edit"), { key: "Escape" });
  expect(signal.aborted).toBe(true);
  expect((await screen.findByRole<HTMLInputElement>("textbox")).value).toBe(entry.name);
});

const cases: [string, Evaluation["condition"]][] = [
  ["Missing", "Missing"],
  ["Stale", { Stale: measured }],
  ["Estimated", { Estimated: { ...measured, evidence: "Unknown" } }],
  ["Unavailable", { Unavailable: { ...measured, evidence: "Unknown" } }],
  ["NotAbove", { NotAbove: { ...measured, evidence: { Measured: 30 } } }],
];
for (const [key, condition] of cases) {
  test(`history uses the backend ${key} result and hides untrusted provider fields`, async () => {
    const api = fakeApi({ [route]: { body: populated } });
    const { page } = open();
    await find("New automation");
    const skipped = { ...run, delivery: null, evaluation: { ...passed, decision: { Skip: "Unknown" }, condition } };
    api.route(route, { body: { History: [{ Visible: { name: "Dryer", run: skipped, token: "DO-NOT-LEAK" } }] } });
    await click("Run history");
    await click(/Dryer/);
    await find("Back to history");
    expect(page.querySelector("[data-result]")?.getAttribute("data-result")).toBe(key);
    expect(page.querySelectorAll("time")).toHaveLength(key === "Missing" ? 2 : 3);
    expect(page.textContent).not.toContain("DO-NOT-LEAK"); // allow-text-assert: provider secret must be absent.
  });
}
