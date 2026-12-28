import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { ProjectNote } from "../../../project-notes/api";
import { cleanupProjectsFixture, member } from "../../../screen/__tests__/fixture";
import { detail, fixture, project, setText } from "./fixture";

afterEach(cleanupProjectsFixture);

const path = `${detail}/notes`;
const first: ProjectNote = {
  id: "e600bd79-f9aa-4dad-8738-1c6722143236",
  text: "Measure the shelf before the next test.",
  visibility: "personal",
  is_author: true,
  created_at: "2026-12-02T13:00:00Z",
};
const second: ProjectNote = {
  ...first,
  id: "7e955873-2131-4285-975d-61031e058466",
  text: "Use M4 screws for the mount.",
};
const workspace: ProjectNote = { ...second, visibility: "workspace" };
const share = "Show this note to workspace";
const unshare = "Make this note personal";

async function open(api: ReturnType<typeof fixture>) {
  const button = await api.ui.findByRole("button", { name: "Notes" });
  fireEvent.click(button);
  const panel = await api.ui.findByRole("region", { name: "Notes" });
  return { ...within(panel), panel };
}

function row(view: ReturnType<typeof within>, text: string) {
  const items: HTMLElement[] = view.getAllByRole("listitem");
  const card = items.find((item) => within(item).queryByText(text, { exact: true }));
  if (!card) throw new Error("Missing note row");
  return { ...within(card), card };
}

async function empty(view: Awaited<ReturnType<typeof open>>) {
  await waitFor(() => expect(view.panel.getAttribute("data-state")).toBe("empty"));
  expect(view.queryAllByRole("listitem")).toHaveLength(0);
}

test("the Notes view reads on entry and returns focus without keeping a cached note", async () => {
  const api = fixture({
    record: { ...project, can_move: false },
    routes: { [`GET ${path}`]: { body: { notes: [first] } } },
  });
  await api.ui.findByRole("button", { name: "Notes" });
  expect(api.sent("GET", path)).toEqual([]);
  const view = await open(api);
  await view.findByText(first.text);
  expect(document.activeElement === view.getByRole("heading", { name: "Notes" })).toBe(true);
  fireEvent.keyDown(view.getByRole("heading", { name: "Notes" }), { key: "Escape" });
  await waitFor(() => expect(document.activeElement === api.ui.getByRole("button", { name: "Notes" })).toBe(true));
  expect(api.ui.queryByText(first.text)).toBeNull();

  const response = Promise.withResolvers<{ body: { notes: ProjectNote[] } }>();
  api.route(`GET ${path}`, () => response.promise);
  const again = await open(api);
  expect(again.queryByText(first.text)).toBeNull();
  expect(again.panel.getAttribute("data-state")).toBe("loading");
  response.resolve({ body: { notes: [] } });
  await empty(again);
  expect(api.sent("GET", path)).toHaveLength(2);
});

test("the visibility button confirms only the selected author's note and keeps focus on that row", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { body: { notes: [first, second] } } } });
  const view = await open(api);
  await view.findByText(second.text);
  const selected = row(view, second.text);
  const button = selected.getByRole("button", { name: share });
  const confirmed = Promise.withResolvers<{ body: ProjectNote }>();
  const target = `${path}/${second.id}`;
  api.route(`PATCH ${target}`, () => confirmed.promise);
  button.focus();
  fireEvent.click(button);
  await waitFor(() => expect(button.getAttribute("aria-disabled")).toBe("true"));
  fireEvent.click(button);
  expect(selected.card.getAttribute("data-visibility")).toBe("personal");
  api.route(`GET ${path}`, { body: { notes: [first, workspace] } });
  confirmed.resolve({ body: workspace });
  const personal = await selected.findByRole("button", { name: unshare });
  expect(document.activeElement === personal).toBe(true);
  expect(row(view, first.text).card.getAttribute("data-visibility")).toBe("personal");
  expect(api.sent("PATCH", target).map(({ body }) => body)).toEqual([{ visibility: "workspace" }]);
  api.route(`PATCH ${target}`, () => {
    api.route(`GET ${path}`, { body: { notes: [first, second] } });
    return { body: second };
  });
  await waitFor(() => expect(personal.getAttribute("aria-disabled")).toBe("false"));
  fireEvent.click(personal);
  await selected.findByRole("button", { name: share });
  expect(selected.card.getAttribute("data-visibility")).toBe("personal");
});

test("a delayed make-personal receipt does not replace the workspace visibility from a newer change", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { body: { notes: [workspace] } } } });
  const view = await open(api);
  await view.findByText(second.text);
  const selected = row(view, second.text);
  const latest = Promise.withResolvers<{ body: { notes: ProjectNote[] } }>();
  api.route(`PATCH ${path}/${second.id}`, () => {
    // The make-personal write committed, but another tab shared it again before its reply.
    api.route(`GET ${path}`, () => latest.promise);
    return { body: second };
  });
  fireEvent.click(selected.getByRole("button", { name: unshare }));
  await waitFor(() => expect(api.sent("GET", path)).toHaveLength(2));
  expect(selected.card.getAttribute("data-visibility")).toBe("workspace");
  expect(selected.getByRole("button", { name: unshare }).getAttribute("aria-disabled")).toBe("true");
  latest.resolve({ body: { notes: [workspace] } });
  await waitFor(() =>
    expect(selected.getByRole("button", { name: unshare }).getAttribute("aria-disabled")).toBe("false"),
  );
  expect(selected.card.getAttribute("data-visibility")).toBe("workspace");
});

test("a failed read can recover and a note shared by somebody else is read-only", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { status: 503 } } });
  const view = await open(api);
  await view.findByRole("alert");
  expect(view.queryByRole("button", { name: "Add note" })).toBeNull();
  api.route(`GET ${path}`, { body: { notes: [{ ...workspace, is_author: false }] } });
  fireEvent.click(view.getByRole("button", { name: "Try again" }));
  await view.findByText(second.text);
  expect(row(view, second.text).card.getAttribute("data-visibility")).toBe("workspace");
  expect(row(view, second.text).queryByRole("button")).toBeNull();
});

test("new notes start personal and the composer preserves text only until cancelled or confirmed", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { body: { notes: [] } } } });
  const view = await open(api);
  const add = await view.findByRole("button", { name: "Add note" });
  fireEvent.click(add);
  const field = await view.findByLabelText("Note");
  setText(field, "Discard this draft");
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement === view.getByRole("button", { name: "Add note" })).toBe(true));
  fireEvent.click(view.getByRole("button", { name: "Add note" }));
  const reopened = await view.findByLabelText("Note");
  expect(reopened).toHaveProperty("value", "");
  setText(reopened, "é".repeat(2001));
  await waitFor(() => expect(view.getByRole("button", { name: "Save note" })).toHaveProperty("disabled", true));
  setText(reopened, ` ${first.text}\n`);
  api.route(`POST ${path}`, () => {
    api.route(`GET ${path}`, { body: { notes: [first] } });
    return { status: 201, body: first };
  });
  fireEvent.submit(view.getByRole("form", { name: "Add note" }));
  await view.findByText(first.text);
  expect(row(view, first.text).card.getAttribute("data-visibility")).toBe("personal");
  await waitFor(() => expect(view.queryByLabelText("Note") === null).toBe(true));
  expect(api.sent("POST", path).map(({ body }) => body)).toEqual([{ text: first.text }]);
});

test("a refused save keeps the draft but a lost response requires a fresh read before another send", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { body: { notes: [] } }, [`POST ${path}`]: { status: 422 } } });
  const view = await open(api);
  fireEvent.click(await view.findByRole("button", { name: "Add note" }));
  const field = await view.findByLabelText("Note");
  setText(field, first.text);
  const form = view.getByRole("form", { name: "Add note" });
  fireEvent.submit(form);
  expect((await view.findByRole("alert")).getAttribute("data-error")).toBe("notes_save_refused");
  expect(field).toHaveProperty("value", first.text);

  api.route(`POST ${path}`, { status: 503 });
  fireEvent.submit(form);
  const check = await view.findByRole("button", { name: "Check notes" });
  expect(view.getByRole("button", { name: "Save note" })).toHaveProperty("disabled", true);
  fireEvent.submit(form);
  api.route(`GET ${path}`, { body: { notes: [first] } });
  fireEvent.click(check);
  await view.findByText(first.text);
  expect(view.getByLabelText("Note")).toHaveProperty("value", first.text);
  expect(api.sent("POST", path)).toHaveLength(2);
});

test("a denied refresh discards notes and draft and a new visit must read again", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { body: { notes: [second] } } } });
  const view = await open(api);
  const sharing = await view.findByRole("button", { name: share });
  fireEvent.click(view.getByRole("button", { name: "Add note" }));
  setText(await view.findByLabelText("Note"), "Unsubmitted draft");
  api.route(`PATCH ${path}/${second.id}`, () => {
    api.route(`GET ${path}`, { status: 403 });
    return { body: workspace };
  });
  fireEvent.click(sharing);
  expect((await view.findByRole("alert")).getAttribute("data-error")).toBe("notes_access_lost");
  expect(view.queryByText(second.text)).toBeNull();
  expect(view.queryByLabelText("Note")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Project" }));
  api.route(`GET ${path}`, { body: { notes: [] } });
  const again = await open(api);
  await empty(again);
  expect(again.queryByText(second.text)).toBeNull();
  expect(again.queryByLabelText("Note")).toBeNull();
});

test("a denied write withdraws private notes before the project page itself loses access", async () => {
  const api = fixture({
    routes: { [`GET ${path}`]: { body: { notes: [second] } }, [`PATCH ${path}/${second.id}`]: { status: 404 } },
  });
  const view = await open(api);
  fireEvent.click(await view.findByRole("button", { name: share }));
  expect((await view.findByRole("alert")).getAttribute("data-error")).toBe("notes_access_lost");
  expect(view.queryByText(second.text)).toBeNull();
  expect(view.queryByRole("button", { name: "Add note" })).toBeNull();
});

test("profile changes and sign-out clear drafts and a late write cannot reopen the previous notes", async () => {
  const pending = Promise.withResolvers<{ body: ProjectNote }>();
  const api = fixture({
    routes: { [`GET ${path}`]: { body: { notes: [first] } }, [`POST ${path}`]: () => pending.promise },
  });
  const view = await open(api);
  await view.findByText(first.text);
  fireEvent.click(view.getByRole("button", { name: "Add note" }));
  setText(await view.findByLabelText("Note"), second.text);
  fireEvent.submit(view.getByRole("form", { name: "Add note" }));
  await waitFor(() => expect(api.sent("POST", path)).toHaveLength(1));
  api.route(`GET ${path}`, { body: { notes: [] } });
  api.runtime.setSession({ epoch: 2, access: { ...member.access, profile: "other", role: "admin", version: 1 } });
  pending.resolve({ body: second });
  await api.ui.findByRole("button", { name: "Notes" });
  expect(api.ui.queryByText(first.text)).toBeNull();
  const current = await open(api);
  await empty(current);
  expect(current.queryByText(second.text)).toBeNull();
  expect(current.queryByLabelText("Note")).toBeNull();
  fireEvent.click(current.getByRole("button", { name: "Add note" }));
  setText(await current.findByLabelText("Note"), "Other profile draft");
  api.runtime.setSession(null);
  await api.ui.findByRole("link", { name: "Sign in" });
  expect(api.ui.queryByRole("region", { name: "Notes" })).toBeNull();
});

test("leaving the document hides Notes before the browser can keep a history snapshot", async () => {
  const api = fixture({ routes: { [`GET ${path}`]: { body: { notes: [first] } } } });
  const view = await open(api);
  await view.findByText(first.text);
  const notes = api.ui.getByRole("region", { name: "Notes" });
  window.dispatchEvent(new Event("pagehide"));
  expect(notes.hasAttribute("hidden")).toBe(true);
  await api.ui.findByRole("button", { name: "Notes" });
  expect(api.ui.queryByText(first.text) === null).toBe(true);
});
