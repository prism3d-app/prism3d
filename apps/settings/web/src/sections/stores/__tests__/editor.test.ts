import { expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/dom";
import { alert, bench, click, create, endpoint, enter, layer, member, open, read, row, submit } from "./fixture";

const edit = { kind: "edit", id: layer.id } as const;
const update = `PUT ${endpoint}/${layer.id}`;
const remove = `DELETE ${endpoint}/${layer.id}`;

test("an admin edits the selected store and can clear its homepage", async () => {
  const { api } = open([layer, bench]);
  await click(`Edit ${layer.name}`);
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" });
  const homepage = screen.getByLabelText<HTMLInputElement>("Homepage (optional)");
  expect(name.value).toBe(layer.name);
  expect(homepage.value).toBe(layer.homepage);
  enter("Name", "Layer Depot");
  enter("Homepage (optional)", "");
  api.route(update, () => {
    api.route(read, { body: [{ ...layer, name: "Layer Depot", homepage: null }, bench] });
    return { status: 204 };
  });
  await submit("Save changes");
  expect(within(await row("Layer Depot")).queryByRole("link")).toBeNull();
  await row(bench.name);
  expect(api.sent("PUT", `${endpoint}/${layer.id}`).at(-1)?.body).toEqual({ name: "Layer Depot", homepage: null });
  expect(screen.queryByRole("listitem", { name: layer.name })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

test("cancelling archive keeps the pending edit; confirming removes only the selected store", async () => {
  const { api } = open([layer, bench], edit);
  await screen.findByRole("textbox", { name: "Name" });
  enter("Name", "Pending name");
  await click("Archive store");
  await screen.findByRole("region", { name: `Archive ${layer.name}?` });
  await click("Cancel");
  expect((await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" })).value).toBe("Pending name");
  await click("Archive store");
  await screen.findByRole("region", { name: `Archive ${layer.name}?` });
  api.route(remove, () => {
    api.route(read, { body: [bench] });
    return { status: 204 };
  });
  await click("Archive store");
  await row(bench.name);
  const request = api.sent("DELETE", `${endpoint}/${layer.id}`).at(-1);
  expect(request?.headers.get("X-Filament-If-Profile")).toBe("ada");
  expect(request?.body).toBeUndefined();
  expect(screen.queryByRole("listitem", { name: layer.name })).toBeNull();
});

test("a failed create preserves the draft and Retry resends the same identity and fields", async () => {
  const { api } = open([]);
  const pending = Promise.withResolvers<{ status: number }>();
  api.route(create, () => pending.promise);
  await click("Add store");
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" });
  enter("Name", "Print Depot");
  enter("Homepage (optional)", "https://depot.invalid");
  await submit("Add store");
  expect((await screen.findByRole("status")).textContent?.trim().length).toBeGreaterThan(0);
  expect(name.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Cancel" }).disabled).toBe(true);
  pending.resolve({ status: 503 });
  await alert("save_failed");
  expect(name.value).toBe("Print Depot");
  expect(screen.getByLabelText<HTMLInputElement>("Homepage (optional)").value).toBe("https://depot.invalid");
  const body = api.sent("POST", endpoint)[0]?.body;
  expect(body).toEqual({
    id: expect.any(String),
    fields: { name: "Print Depot", homepage: "https://depot.invalid" },
    separate_from: null,
  });
  if (!body || typeof body !== "object" || !("id" in body) || typeof body.id !== "string")
    throw new Error("Expected a client-generated store ID");
  const [first, second, version, variant, last] = body.id.split("-");
  expect([first?.length, second?.length, version?.length, variant?.length, last?.length]).toEqual([8, 4, 4, 4, 12]);
  expect(version?.[0]).toBe("4");
  expect(["8", "9", "a", "b"]).toContain(variant?.[0] ?? "");
  const id = body.id;
  api.route(create, () => {
    api.route(read, { body: [{ id, name: "Print Depot", homepage: "https://depot.invalid" }] });
    return { body: { kind: "saved" } };
  });
  await click("Retry");
  await row("Print Depot");
  expect(api.sent("POST", endpoint).at(-1)?.body).toEqual(body);
  expect(screen.queryByRole("alert")).toBeNull();
});

test.each([
  ["store_name_invalid", "Name", "Layer Depot"],
  ["store_homepage_invalid", "Homepage (optional)", "https://depot.invalid"],
])("server validation marks the field for %s and allows correction", async (code, label, corrected) => {
  const { api } = open([layer], edit);
  api.route(update, { status: 422, body: { code } });
  await submit("Save changes");
  await alert(code);
  const input = screen.getByLabelText(label);
  expect(input.getAttribute("aria-invalid")).toBe("true");
  enter(label, corrected);
  await waitFor(() => expect(input.getAttribute("aria-invalid")).toBe("false"));
  expect(screen.queryByRole("alert")).toBeNull();
});

test.each([
  [403, "denied"],
  [409, "store_changed"],
] as const)("archive refusal %i disallows retry against the unverified store", async (status, code) => {
  const { api } = open([layer], { kind: "archive", id: layer.id });
  api.route(remove, { status, body: { code } });
  await click("Archive store");
  await alert(code);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Archive store" }).disabled).toBe(true);
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

test("a role change during a write releases it and discards the previous admin's editor", async () => {
  const { api, element, runtime } = open([layer], edit);
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const pending = Promise.withResolvers<{ status: number }>();
  api.route(update, (_, init) => {
    started.resolve(init?.signal);
    return pending.promise;
  });
  const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Name" });
  enter("Name", "Unsaved name");
  await submit("Save changes");
  const signal = await started.promise;
  const settings = element.settings;
  if (!settings) throw new Error("Expected a Settings context");
  const session = { epoch: settings.session.epoch + 1, access: member };
  runtime.setSession(session);
  element.settings = { ...settings, session };
  expect(signal?.aborted).toBe(true);
  pending.resolve({ status: 204 });
  await row(layer.name);
  expect(name.isConnected).toBe(false);
  expect(screen.queryByRole("button", { name: `Edit ${layer.name}` })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});
