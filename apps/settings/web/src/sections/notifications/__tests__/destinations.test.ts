import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { click, empty, enter, notice, ntfy, open, phone, submit } from "./fixture";

test("a private topic is disabled on creation; the list comes from Host and never echoes credentials", async () => {
  const { api, path, read, writes } = open();
  const token = await ntfy();
  expect(token.type).toBe("password");
  expect(token.autocomplete).toBe("new-password");
  expect(screen.getByLabelText<HTMLInputElement>("Server").value).toBe("https://ntfy.sh");
  enter("Access token (optional)", "fictional");
  api.route(read, { body: { ...empty, destinations: [{ ...phone, token: "untrusted" }] } });
  await submit("Check and save");
  const item = await screen.findByRole("button", { name: "Phone" });
  expect(token.value).toBe("");
  expect(api.sent("GET", path)[0]?.headers.get("X-Filament-If-Profile")).toBe("alex");
  expect(api.sent("PUT", path)[0]?.headers.get("X-Filament-If-Profile")).toBe("alex");
  expect(writes()).toEqual([
    {
      action: "add",
      name: "Phone",
      enabled: false,
      target: { provider: "ntfy", server: "https://ntfy.sh", topic: "private-topic", token: "fictional" },
    },
  ]);
  fireEvent.click(item);
  await screen.findByRole("switch", { checked: false });
  for (const secret of ["fictional", "untrusted", "private-topic"]) {
    expect(document.body.textContent).not.toContain(secret); // allow-text-assert: no private input in the summary
  }
});

test("changing server or topic clears the token; a replacement is a separate disabled add", async () => {
  const { writes } = open({ ...empty, destinations: [phone] });
  const token = await ntfy();
  enter("Access token (optional)", "old");
  enter("Server", "https://push.example:8181/");
  expect(token.value).toBe("");
  enter("Access token (optional)", "new");
  enter("Topic", "other_topic");
  expect(token.value).toBe("");
  await submit("Check and save");
  await screen.findByRole("button", { name: "Add destination" });
  expect(writes()).toEqual([
    {
      action: "add",
      name: "Phone",
      enabled: false,
      target: { provider: "ntfy", server: "https://push.example:8181/", topic: "other_topic" },
    },
  ]);
});

test.each([
  ["Display name", "🥁".repeat(33), "name"],
  ["Server", "https://example.test/topic/..", "server"],
  ["Server", "https://a@ntfy.sh", "server"],
  ["Server", "http://plain.example", "server"],
  ["Topic", "two,topics", "topic"],
  ["Access token (optional)", "two tokens", "token"],
])("invalid %s identifies the field and never leaves the editor (%s)", async (label, value, code) => {
  const { writes } = open();
  await ntfy();
  enter(label, value);
  await submit("Check and save");
  await notice(code);
  expect(screen.getByLabelText(label).getAttribute("aria-invalid")).toBe("true");
  expect(writes()).toEqual([]);
});

test.each([
  [409, "notification_key_unavailable", "key"],
  [422, "invalid_notification_destination", "invalid"],
])("Host %i clears the submitted secret and never shows raw failure payloads", async (status, code, problem) => {
  const { api, write, writes } = open();
  const token = await ntfy();
  const secret = "fixture-value";
  enter("Access token (optional)", secret);
  api.route(write, { status, body: { code, error: secret } });
  await submit("Check and save");
  await notice(problem);
  expect(token.value).toBe("");
  expect(document.body.textContent).not.toContain(secret); // allow-text-assert: a refusal must not echo the token
  api.route(write, { status: 204 });
  enter("Topic", "revised");
  await submit("Check and save");
  await screen.findByRole("button", { name: "Add destination" });
  expect(writes()[1]).toEqual({
    action: "add",
    name: "Phone",
    enabled: false,
    target: { provider: "ntfy", server: "https://ntfy.sh", topic: "revised" },
  });
});

test("enable, disable and remove require confirmation against each new revision", async () => {
  const { api, read, writes } = open({ ...empty, destinations: [phone] });
  await click("Phone");
  fireEvent.click(await screen.findByRole("switch", { name: "Enable Phone" }));
  await click("Cancel");
  expect(writes()).toEqual([]);
  fireEvent.click(await screen.findByRole("switch", { checked: false }));
  api.route(read, { body: { ...empty, destinations: [{ ...phone, enabled: true, revision: "r2" }] } });
  await click("Enable destination");
  await click("Phone");
  fireEvent.click(await screen.findByRole("switch", { checked: true }));
  api.route(read, { body: { ...empty, destinations: [{ ...phone, revision: "r3" }] } });
  await click("Disable destination");
  await click("Phone");
  await click("Remove");
  api.route(read, { body: empty });
  await click("Remove destination");
  await screen.findByRole("button", { name: "Add destination" });
  expect(screen.queryByRole("button", { name: "Phone" })).toBeNull();
  expect(writes()).toEqual([
    { action: "enable", enabled: true, id: "one", revision: "r1" },
    { action: "enable", enabled: false, id: "one", revision: "r2" },
    { action: "remove", id: "one", revision: "r3" },
  ]);
});

test("a stale removal loads the replacement but never targets it by name", async () => {
  const { api, read, write, writes } = open({ ...empty, destinations: [phone] });
  await click("Phone");
  await click("Remove");
  api.route(write, { status: 409, body: { code: "notification_destination_changed" } });
  api.route(read, { body: { ...empty, destinations: [{ ...phone, id: "replacement", enabled: true }] } });
  await click("Remove destination");
  await notice("conflict");
  await click("Phone");
  await screen.findByRole("switch", { checked: true });
  expect(writes()).toEqual([{ action: "remove", id: "one", revision: "r1" }]);
});

test("a refreshed revision cancels an open confirmation instead of updating its target", async () => {
  const { api, element, settings, read, writes } = open({ ...empty, destinations: [phone] });
  await click("Phone");
  await click("Remove");
  await screen.findByRole("button", { name: "Remove destination" });
  element.settings = { ...settings, visible: false };
  await element.updateComplete;
  api.route(read, { body: { ...empty, destinations: [{ ...phone, revision: "r2", enabled: true }] } });
  element.settings = settings;
  await notice("conflict");
  expect(screen.queryByRole("button", { name: "Remove destination" })).toBeNull();
  await click("Phone");
  await screen.findByRole("switch", { checked: true });
  expect(writes()).toEqual([]);
});

test("duplicate submits are locked and a lost reply is reconciled without retry", async () => {
  const { api, read, write, writes } = open();
  const put = Promise.withResolvers<never>();
  api.route(write, () => put.promise);
  await ntfy();
  await submit("Check and save");
  const submitter = screen.getByRole<HTMLButtonElement>("button", { name: "Check and save" });
  await waitFor(() => expect(submitter.disabled).toBe(true));
  if (!submitter.form) throw new Error("Missing setup form");
  fireEvent.submit(submitter.form);
  api.route(read, { body: { ...empty, destinations: [phone] } });
  put.reject(new Error("disconnected"));
  await notice("unconfirmed");
  await screen.findByRole("button", { name: "Phone" });
  expect(writes()).toHaveLength(1);
});
