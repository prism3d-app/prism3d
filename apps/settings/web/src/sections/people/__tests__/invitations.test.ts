import { afterEach, beforeEach, expect, jest, setSystemTime, spyOn, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import type { FetchApi } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import {
  cleanup,
  click,
  place,
  runtime,
  screen,
  settings,
  signInReturn,
  status,
} from "../../sign-in/__tests__/fixture";
import { SettingsPeople } from "../people";
import { type Invite, newInvite, roster } from "../roster";

const created = "2026-12-01T12:00:00Z";
const expires = "2026-12-08T12:00:00Z";
const pending = { id: "first", created_at: created, expires_at: expires };
const code = "ABCD-EFGH-JKMN";
const link = "http://localhost/login/invite#ABCD-EFGH-JKMN";
const issued = { id: pending.id, expires_at: expires, code, link };
const create = "Create invite code";
const path = "/api/people/invites";
const list = (invites: Invite[]) => Response.json({ you: "ada", people: [], invites });
const reply = (body: unknown) => Response.json(body, { status: 201 });

beforeEach(() => {
  setSystemTime(new Date(created));
});

afterEach(() => {
  cleanup();
  jest.restoreAllMocks();
  jest.useRealTimers();
  setSystemTime();
});

function mount(fetch: FetchApi) {
  const section = new SettingsPeople();
  section.settings = settings(fetch);
  return place(section);
}

function open(answer: Response | Promise<Response> = reply(issued)) {
  let made = false;
  return mount(async (url, init) => {
    if (url === "/api/people") return list(made ? [pending] : []);
    if (url !== path || init.method !== "POST") return status(404);
    made = true;
    return answer;
  });
}

function notes(element: HTMLElement) {
  return within(element)
    .getAllByRole("note")
    .map((note) => {
      expect(note.textContent?.trim().length).toBeGreaterThan(0);
      return { ...note.dataset };
    });
}

function noSecret(section: HTMLElement) {
  expect(section.textContent).not.toContain(code); // allow-text-assert: no secret, even in hidden DOM.
  expect(within(section).queryByRole("status")).toBeNull();
  expect(within(section).queryByRole("button", { name: "Copy code" })).toBeNull();
}

test("only the issued status offers the non-navigating link and manual code; Done leaves a secret-free pending row", async () => {
  const browser = () => [location.href, history.length, history.state, localStorage.length, sessionStorage.length];
  const initial = browser();
  const section = open();
  const trigger = await screen.findByRole("button", { name: create });
  trigger.focus();
  fireEvent.click(trigger);
  const shown = await screen.findByRole("status");
  const row = await screen.findByRole("article", { name: "Invite code" });
  expect(document.activeElement).toBe(trigger);
  expect(within(shown).getByRole("definition", { name: "Invitation link" }).textContent).toBe(link);
  expect(within(shown).queryByRole("link")).toBeNull();
  expect(within(shown).getByRole("code").textContent).toBe(code);
  expect(within(shown).getByRole("time").getAttribute("datetime")).toBe(expires);
  expect(notes(shown)).toEqual([{ consequence: "private-once" }, { consequence: "one-user" }]);
  expect(browser()).toEqual(initial);
  expect(row.textContent).not.toContain(code); // allow-text-assert: no secret in the pending list.
  expect(row.dataset["state"]).toBe("pending");
  expect(
    within(row)
      .getAllByRole("time")
      .map((time) => time.getAttribute("datetime")),
  ).toEqual([created, expires]);
  const done = screen.getByRole("button", { name: "Done" });
  done.focus();
  fireEvent.click(done);
  await section.updateComplete;
  expect(document.activeElement).toBe(trigger);
  noSecret(section);
  expect(browser()).toEqual(initial);
  expect(notes(row)).toEqual([{ recovery: "withdraw-before-replacing" }]);
  expect(within(row).getByRole("button", { name: "Withdraw" })).toHaveProperty("disabled", false);
});

test.each(["link", "code"])(
  "a blocked copy selects just the %s, then successful copy announces recovery",
  async (field) => {
    const copy = spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("denied"));
    const section = open();
    await click(create);
    const button = await screen.findByRole("button", { name: `Copy ${field}` });
    button.focus();
    fireEvent.click(button);
    const warning = await screen.findByRole("alert");
    expect(notes(warning)).toEqual([{ recovery: `select-${field}` }]);
    const value = field === "code" ? code : link;
    expect(document.getSelection()?.toString()).toBe(value);
    expect(document.activeElement).toBe(button);
    copy.mockResolvedValue(undefined);
    fireEvent.click(button);
    await setImmediate();
    expect(copy).toHaveBeenLastCalledWith(value);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(notes(screen.getByRole("status"))).toEqual([
      { copied: field },
      { consequence: "private-once" },
      { consequence: "one-user" },
    ]);
    await click("Done");
    await section.updateComplete;
    expect(document.getSelection()?.toString()).toBe("");
    noSecret(section);
  },
);

test.each([
  { origin: "https://workshop.example:8443", allowed: true },
  { origin: "http://localhost:8080", allowed: true },
  { origin: "http://localhost.example", allowed: false },
  { origin: "http://127.0.0.1", allowed: true },
  { origin: "http://[::1]:8080", allowed: true },
  { origin: "http://127.0.0.2", allowed: false },
])("a same-origin link on $origin is shareable: $allowed", async ({ origin, allowed }) => {
  const candidate = `${origin}/login/invite#${code}`;
  const invite = await newInvite(reply({ ...issued, link: candidate }), new URL(origin));
  expect(invite?.link).toBe(allowed ? candidate : null);
});

test.each([
  null,
  `https://other.example/login/invite#${code}`,
  `http://localhost:8080/login/invite#${code}`,
  `http://name@localhost/login/invite#${code}`,
  `http://localhost/login/invite?join#${code}`,
  `http://localhost/other/../login/invite#${code}`,
  `${link}-other`,
  `/login/invite#${code}`,
])("link %s is unavailable; only the manual code can be copied", async (candidate) => {
  const copy = spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  open(reply({ ...issued, link: candidate }));
  await click(create);
  const shown = await screen.findByRole("status");
  expect(within(shown).queryByRole("definition", { name: "Invitation link" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
  expect(within(shown).getByRole("code").textContent).toBe(code);
  await click("Copy code");
  expect(copy).toHaveBeenCalledWith(code);
});

test.each([undefined, 123])(
  "a malformed link field (%s) is an unread creation, never a legacy secret",
  async (invalid) => {
    const section = open(reply({ ...issued, link: invalid }));
    await click(create);
    await screen.findByRole("button", { name: "Withdraw" });
    expect(screen.getByRole("alert").dataset["code"]).toBe("unread_invite");
    noSecret(section);
  },
);

test("the Host deadline retires both values and Withdraw even when the local clock is behind", async () => {
  jest.useFakeTimers({ now: new Date(created) });
  const headers = { Date: "Tue, 08 Dec 2026 11:59:59 GMT" };
  const section = mount(async (url) =>
    url === path
      ? Response.json(issued, { status: 201, headers })
      : Response.json({ you: "ada", people: [], invites: [pending] }, { headers }),
  );
  await click(create);
  await setImmediate();
  jest.advanceTimersByTime(999);
  await setImmediate();
  expect(screen.getByRole("code").textContent).toBe(code);
  jest.advanceTimersByTime(1);
  await setImmediate();
  noSecret(section);
  expect(screen.getByRole("article").dataset["state"]).toBe("expired");
  expect(screen.queryByRole("button", { name: "Withdraw" })).toBeNull();
});

test("a screen left open hides both secrets after five minutes without expiring the pending invitation", async () => {
  jest.useFakeTimers({ now: new Date(created) });
  const section = open();
  await click(create);
  await setImmediate();
  expect(screen.getByRole("code").textContent).toBe(code);
  jest.advanceTimersByTime(300_000);
  await setImmediate();
  noSecret(section);
  expect(screen.getByRole("button", { name: "Withdraw" })).toHaveProperty("disabled", false);
});

test("a fresh roster without the issued invitation clears the reveal even when there are other pending rows", async () => {
  const other = { ...pending, id: "other" };
  const reads = [list([other]), list([pending, other]), list([other])];
  const section = mount(async (url) => (url === path ? reply(issued) : (reads.shift() ?? status(503))));
  await click(create);
  await screen.findByRole("status");
  await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(2));
  const watch = runtime().watch(roster, () => {});
  watch.retry();
  await waitFor(() => expect(screen.getAllByRole("article")).toHaveLength(1));
  watch.unsubscribe();
  noSecret(section);
  expect(screen.getByRole("button", { name: "Withdraw" })).toHaveProperty("disabled", false);
});

test.each(["category", "pagehide", "visibilitychange", "disconnect", "session"])(
  "%s discards the invitation even if a clipboard failure arrives later",
  async (reason) => {
    const copying = Promise.withResolvers<void>();
    spyOn(navigator.clipboard, "writeText").mockReturnValue(copying.promise);
    const section = open();
    await click(create);
    await click("Copy link");
    const context = section.settings;
    if (reason === "category" && context) section.settings = { ...context, visible: false };
    if (reason === "pagehide") window.dispatchEvent(new Event("pagehide"));
    if (reason === "visibilitychange") document.dispatchEvent(new Event("visibilitychange"));
    if (reason === "disconnect") section.remove();
    if (reason === "session") runtime().setSession(null);
    await section.updateComplete;
    noSecret(section);
    if (reason === "disconnect") document.body.append(section);
    section.settings = context;
    copying.reject(new Error("blocked"));
    await setImmediate();
    noSecret(section);
    expect(screen.queryByRole("alert")).toBeNull();
  },
);

test("switching away and back before creation finishes exposes only the pending row", async () => {
  const answer = Promise.withResolvers<Response>();
  const section = open(answer.promise);
  const context = section.settings;
  if (!context) throw new Error("Expected Settings");
  await click(create);
  section.settings = { ...context, visible: false };
  await section.updateComplete;
  section.settings = context;
  await section.updateComplete;
  answer.resolve(reply(issued));
  await screen.findByRole("button", { name: "Withdraw" });
  noSecret(section);
});

test("a lost creation followed by a failed roster read allows only a read before explicit withdrawal", async () => {
  const writes: string[] = [];
  const reads = [list([]), status(503), list([pending]), list([])];
  const section = mount(async (url, init) => {
    if (url === "/api/people") return reads.shift() ?? status(503);
    writes.push(`${init.method} ${url}`);
    return init.method === "POST" ? status(502) : status(204);
  });
  await click(create);
  const check = await screen.findByRole("button", { name: "Check People" });
  await setImmediate();
  const warning = screen.getAllByRole("alert").find((alert) => alert.dataset["code"] === "invite_unconfirmed");
  if (!warning) throw new Error("Expected uncertain invitation");
  expect(notes(warning)).toEqual([{ consequence: "may-be-pending" }, { recovery: "check-before-replacing" }]);
  expect(screen.getByRole("button", { name: create }).getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(check);
  const withdraw = await screen.findByRole("button", { name: "Withdraw" });
  noSecret(section);
  fireEvent.click(withdraw);
  await setImmediate();
  expect(screen.queryByRole("article")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(writes).toEqual(["POST /api/people/invites", "DELETE /api/people/invites/first"]);
});

test("uncertain withdrawal hides the secret and only an explicit choice after rechecking can withdraw again", async () => {
  const deletes: string[] = [];
  const reads = [list([]), list([pending]), status(503), list([pending]), list([])];
  const section = mount(async (url, init) => {
    if (url === "/api/people") return reads.shift() ?? status(503);
    if (url === path) return reply(issued);
    if (init.method !== "DELETE") return status(404);
    deletes.push(url);
    if (deletes.length === 1) throw new TypeError("Disconnected");
    return status(204);
  });
  await click(create);
  await screen.findByRole("status");
  const ready = () => expect(screen.getByRole("button", { name: "Withdraw" }).hasAttribute("disabled")).toBe(false);
  await waitFor(ready);
  await click("Withdraw");
  await click("Check People");
  await waitFor(ready);
  expect(notes(screen.getByRole("alert"))).toEqual([
    { consequence: "may-still-work" },
    { recovery: "check-before-withdrawing" },
  ]);
  expect(deletes).toEqual(["/api/people/invites/first"]);
  noSecret(section);
  await click("Withdraw");
  await waitFor(() => expect(screen.queryAllByRole("article").length).toBe(0));
  expect(deletes).toEqual(["/api/people/invites/first", "/api/people/invites/first"]);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("an expired session on creation returns to sign-in without retaining a prior invitation", async () => {
  const answers = [reply(issued), status(401)];
  const section = mount(async (url) => (url === path ? (answers.shift() ?? status(500)) : list([pending])));
  await click(create);
  await screen.findByRole("status");
  const destination = await signInReturn("/settings", () => click(create));
  expect(destination).toBe("/login?next=%2Fsettings");
  noSecret(section);
});
