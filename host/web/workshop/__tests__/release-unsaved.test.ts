import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { leaveWithoutAsking } from "../../../../shared/web/src/unsaved";
import { openRelease } from "../../src/release/shell";
import { fakeApi } from "./fake-api";
import { TestHistory } from "./test-history";
import { groupLink, workspaceLink } from "./workspace-links";

const permissions = "GET /api/session/permissions";
const user = { role: "user", profile: "ada", version: 0, printer_ids: null };
let history: TestHistory;
let close: (() => void) | undefined;

beforeEach(() => {
  history = new TestHistory();
});

afterEach(() => {
  close?.();
  close = undefined;
  history.remove();
});

function placed(tag: string) {
  return waitFor(() => {
    const page = document.querySelector<HTMLElement>(`main > ${tag}`);
    if (!page) throw new Error(`${tag} is not placed`);
    return page;
  });
}

/** Help, then Print queue with a fixture editor that has unsaved changes. */
async function editing() {
  const api = fakeApi({ [permissions]: { body: user } });
  window.history.replaceState(null, "", "/help");
  const root = document.createElement("div");
  document.body.append(root);
  close = await openRelease(root, "prism3d");
  await placed("help-page");
  fireEvent.click(await groupLink("Printers", "Print queue"));
  const page = await placed("production-page");
  const field = document.createElement("input");
  field.dataset["unsaved"] = "";
  page.append(field);
  field.focus();
  fireEvent.input(field);
  return { api, page, field };
}

const prompt = () => screen.findByRole("alertdialog", { name: "Leave without saving?" });
const asked = () => screen.queryByRole("alertdialog") !== null;
const answer = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

/** Whether the browser would show its own warning. */
const warns = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

test("a link asks first. Stay keeps the editor, and Leave opens the link once", async () => {
  const { page, field } = await editing();
  const library = await workspaceLink("Library");
  expect(asked()).toBe(false);
  expect(location.pathname).toBe("/printers/queue");
  fireEvent.click(library);
  await prompt();
  expect(screen.getByRole("button", { name: "Stay" }).hasAttribute("autofocus")).toBe(true);
  answer("Stay");
  expect(asked()).toBe(false);
  expect(page.contains(field)).toBe(true);
  expect(location.pathname).toBe("/printers/queue");

  fireEvent.click(await workspaceLink("Library"));
  await prompt();
  answer("Leave without saving");
  await placed("projects-page");
  expect(asked()).toBe(false);
  expect(page.isConnected).toBe(false);
  expect(history.paths).toEqual(["/help", "/printers/queue", "/workspace/library"]);
});

test("Back and Forward ask at the editor's own address, and Leave goes where the person was going", async () => {
  const { page } = await editing();
  fireEvent.click(await workspaceLink("Library"));
  answer("Leave without saving");
  await placed("projects-page");
  history.go(-1);
  const again = await placed("production-page");
  again.toggleAttribute("data-unsaved", true);
  fireEvent.input(again);
  expect(again === page).toBe(false);

  history.go(1);
  await prompt();
  expect(location.pathname).toBe("/printers/queue");
  answer("Stay");
  expect(again.isConnected).toBe(true);
  history.go(-1);
  await prompt();
  expect(location.pathname).toBe("/printers/queue");
  history.go(1);
  answer("Leave without saving");
  await placed("projects-page");
  expect(location.pathname).toBe("/workspace/library");
});

test("a prompt that opens again before its close is reported stays open", async () => {
  await editing();
  history.go(-1);
  const dialog = await prompt();
  fireEvent(dialog, new Event("close"));
  expect(asked()).toBe(true);
  answer("Leave without saving");
  await placed("help-page");
});

test("only a move that leaves the page asks", async () => {
  const { page, field } = await editing();
  const ignore = (event: Event) => event.preventDefault();
  window.addEventListener("click", ignore);
  for (const [href, attributes] of [
    ["/printers/queue#queue", {}],
    ["mailto:ada@example.com", {}],
    ["/workspace/library", { target: "_blank" }],
    ["/api/files/one", { download: "" }],
  ] as const) {
    const link = document.createElement("a");
    link.href = href;
    for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value);
    page.append(link);
    fireEvent.click(link);
    expect([href, asked()]).toEqual([href, false]);
  }
  window.removeEventListener("click", ignore);
  window.history.pushState(null, "", "/printers/queue#queue");
  history.go(-1);
  expect(asked()).toBe(false);
  expect(page.isConnected).toBe(true);

  field.removeAttribute("data-unsaved");
  expect(warns()).toBe(false);
  fireEvent.click(await workspaceLink("Library"));
  await placed("projects-page");
});

test("an editor's own Cancel leaves without asking", async () => {
  const { page } = await editing();
  const cancel = document.createElement("a");
  cancel.href = "/workspace/library";
  cancel.dataset["discard"] = "";
  page.append(cancel);
  fireEvent.click(cancel);
  expect(asked()).toBe(false);
  await placed("projects-page");
});

test("a new document shows the browser's warning, unless the app itself has to leave", async () => {
  const { api, field } = await editing();
  api.route("POST /logout", { status: 204 });
  expect(warns()).toBe(true);
  leaveWithoutAsking();
  expect(warns()).toBe(false);
  fireEvent.input(field);
  expect(warns()).toBe(true);
  fireEvent.submit(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(warns()).toBe(false));
});

test("losing access closes the prompt and goes to sign-in at once", async () => {
  const { api, page } = await editing();
  fireEvent.click(await workspaceLink("Library"));
  await prompt();
  using assign = spyOn(location, "assign").mockImplementation(() => {});
  api.route(permissions, { status: 401 });
  fireEvent(window, new Event("focus"));
  await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
  expect(asked()).toBe(false);
  expect(warns()).toBe(false);
  expect(page.isConnected).toBe(false);
});

test("the open page takes focus when the link that asked is gone", async () => {
  await editing();
  const link = await workspaceLink("Library");
  link.focus();
  fireEvent.click(link);
  await prompt();
  link.remove();
  answer("Stay");
  await waitFor(() => expect(document.activeElement === document.querySelector("main")).toBe(true));
});

test("Leave still opens a link that is gone", async () => {
  await editing();
  const link = document.createElement("a");
  link.href = "/workspace/library";
  document.querySelector("main")?.append(link);
  fireEvent.click(link);
  link.remove();
  answer("Leave without saving");
  await placed("projects-page");
});
