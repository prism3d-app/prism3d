import { expect, test } from "bun:test";
import { screen, waitFor, within } from "@testing-library/dom";
import { alert, bench, click, directory, enabled, endpoint, layer, member, open, read, row, submit } from "./fixture";

test("a member's editor address shows a read-only list with safe outbound links", async () => {
  const { api } = open([layer, bench], { kind: "edit", id: layer.id }, member);
  const homepage = within(await row(layer.name)).getByRole("link");
  expect(homepage.getAttribute("href")).toBe(layer.homepage);
  expect(homepage.getAttribute("target")).toBe("_blank");
  expect(homepage.getAttribute("rel")).toBe("noopener noreferrer");
  expect(within(await row(bench.name)).queryByRole("link")).toBeNull();
  expect((await directory()).queryAllByRole("button")).toEqual([]);
  expect(api.sent("GET", endpoint)[0]?.headers.get("X-Filament-If-Profile")).toBe("rowan");
});

test("a pending list cannot be edited and starts fresh after disconnect", async () => {
  const { api, element } = open();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const reply = Promise.withResolvers<{ body: (typeof layer)[] }>();
  api.route(read, (_, init) => {
    started.resolve(init?.signal);
    return reply.promise;
  });
  const signal = await started.promise;
  const panel = await directory();
  expect(panel.getByRole("status").textContent?.trim().length).toBeGreaterThan(0);
  expect(panel.queryByRole("button", { name: "Add store" })).toBeNull();
  element.remove();
  expect(signal?.aborted).toBe(true);
  reply.resolve({ body: [layer] });
  api.route(read, { body: [] });
  document.body.append(element);
  const add = await enabled("Add store");
  expect(add.dataset["action"]).toBe("primary");
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
});

test.each([
  { status: 503 },
  { body: [{ ...layer, homepage: "not a URL" }] },
  { body: [{ ...layer, homepage: "javascript:alert(1)" }] },
  { body: [{ ...layer, homepage: "https://fixture:secret@layer.invalid" }] },
  { body: [{ ...layer, id: "invalid" }] },
])("an unavailable or invalid directory is not an empty list and can recover", async (failure) => {
  const { api } = open();
  api.route(read, failure);
  await alert("read_failed");
  expect(screen.queryByRole("listitem")).toBeNull();
  expect(screen.queryByRole("button", { name: "Add store" })).toBeNull();
  api.route(read, { body: [layer] });
  await click("Retry");
  await row(layer.name);
  expect(screen.queryByRole("alert")).toBeNull();
  expect((await enabled("Add store")).dataset["action"]).toBe("secondary");
});

test.each([401, 403])("read refusal %i hides the editor and does not offer retry", async (status) => {
  const { api } = open([], { kind: "edit", id: layer.id });
  api.route(read, { status });
  await alert("denied");
  expect(screen.queryByRole("textbox")).toBeNull();
  expect((await directory()).queryAllByRole("button")).toEqual([]);
});

test("a failed refresh leaves stale rows readable but locks writes until the directory is current", async () => {
  const { api } = open([layer]);
  await click(`Edit ${layer.name}`);
  api.route(`PUT ${endpoint}/${layer.id}`, () => {
    api.route(read, { status: 503 });
    return { status: 204 };
  });
  await submit("Save changes");
  await alert("read_failed");
  await row(layer.name);
  expect(screen.queryByRole("button", { name: `Edit ${layer.name}` })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add store" })).toBeNull();
  api.route(read, { status: 403 });
  await click("Retry");
  await alert("denied");
  expect(screen.queryByRole("listitem", { name: layer.name })).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
});

test("a missing edit target is not an empty editor", async () => {
  open([], { kind: "edit", id: layer.id });
  await waitFor(() => expect(screen.getByRole("status").dataset["code"]).toBe("store_changed"));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
});
