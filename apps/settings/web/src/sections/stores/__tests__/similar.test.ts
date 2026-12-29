import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { alert, click, create, enabled, endpoint, enter, layer, open, read, row, submit } from "./fixture";

const candidate = "Layer Supply East";

async function proposeSimilar() {
  await screen.findByRole("textbox", { name: "Name" });
  enter("Name", candidate);
  enter("Homepage (optional)", layer.homepage);
  await submit("Add store");
  const warning = await waitFor(() => {
    const status = screen.getByRole("status");
    expect(status.dataset["code"]).toBe("similar_store");
    return status;
  });
  expect(warning.textContent?.trim().length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "Add store" })).toBeNull();
}

test("using the match returns to the directory and refreshes a store not in the original read", async () => {
  const { api } = open([], { kind: "add" });
  const refreshed = Promise.withResolvers<{ body: (typeof layer)[] }>();
  api.route(create, () => {
    api.route(read, () => refreshed.promise);
    return { body: { kind: "similar", store: layer, same_homepage: false } };
  });
  await proposeSimilar();
  await click(`Use ${layer.name}`);
  await screen.findByRole("region", { name: "Stores" });
  expect(screen.queryByRole("button", { name: "Add store" })).toBeNull();
  refreshed.resolve({ body: [layer] });
  await row(layer.name);
  expect(screen.queryByRole("listitem", { name: candidate })).toBeNull();
});

test("adding a separate store confirms the exact match without changing the proposed identity", async () => {
  const { api } = open([layer], { kind: "add" });
  api.route(create, { body: { kind: "similar", store: layer, same_homepage: true } });
  await proposeSimilar();
  const first = api.sent("POST", endpoint)[0]?.body;
  if (!first || typeof first !== "object" || !("id" in first) || typeof first.id !== "string")
    throw new Error("Expected a proposed store ID");
  const id = first.id;
  api.route(create, () => {
    api.route(read, { body: [layer, { id, name: candidate, homepage: layer.homepage }] });
    return { body: { kind: "saved" } };
  });
  await click("Add as a separate store");
  await row(candidate);
  await row(layer.name);
  expect(api.sent("POST", endpoint).at(-1)?.body).toEqual({
    id,
    fields: { name: candidate, homepage: layer.homepage },
    separate_from: layer.id,
  });
});

test.each([{ kind: "unknown" }, { kind: "similar", store: layer, same_homepage: null }])(
  "an unrecognized write response keeps the draft retryable",
  async (body) => {
    const { api } = open([], { kind: "add" });
    api.route(create, { body });
    await screen.findByRole("textbox", { name: "Name" });
    enter("Name", candidate);
    await submit("Add store");
    await alert("save_failed");
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Name" }).value).toBe(candidate);
    await enabled("Retry");
    expect(screen.queryByRole("button", { name: "Add as a separate store" })).toBeNull();
  },
);

test("submitting the form again cannot bypass confirmation of a similar store", async () => {
  const { api, element } = open([layer], { kind: "add" });
  api.route(create, { body: { kind: "similar", store: layer, same_homepage: true } });
  await proposeSimilar();
  const name = screen.getByRole<HTMLInputElement>("textbox", { name: "Name" });
  if (!name.form) throw new Error("Expected the draft form");
  // Requesting a form submission does not choose either duplicate-warning action.
  fireEvent.submit(name.form);
  await element.updateComplete;
  expect(screen.getByRole("status").dataset["code"]).toBe("similar_store");
  expect(api.sent("POST", endpoint).map(({ body }) => body)).toEqual([
    { id: expect.any(String), fields: { name: candidate, homepage: layer.homepage }, separate_from: null },
  ]);
});
