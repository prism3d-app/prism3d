import { afterEach, expect, setSystemTime, test } from "bun:test";
import type { FetchApi } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, waitForElementToBeRemoved, within } from "@testing-library/dom";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
import { current } from "../../browsers/__tests__/fixture";
import {
  cleanup,
  click,
  enter,
  place,
  runtime,
  screen,
  settings as sectionSettings,
  signInReturn,
  status,
  submit,
} from "../../sign-in/__tests__/fixture";
import { SettingsPeople } from "../people";
import { type Invite, type Person, roster } from "../roster";

afterEach(() => {
  cleanup();
  setSystemTime();
});

function settings(
  fetch: FetchApi,
  input: Partial<Omit<SectionContext, "session">> = {},
  access?: SectionContext["session"]["access"],
  remembered = true,
) {
  return sectionSettings(
    async (path, init) =>
      path === "/api/session/browsers"
        ? Response.json({ current: { ...current, mode: remembered ? "personal" : "shared" }, others: [] })
        : fetch(path, init),
    {
      installed: ["filament", "printers", "production"].map((id) => ({ id, settingsSections: [] })),
      ...input,
    },
    access,
    remembered,
  );
}

const created = "2026-12-01T12:00:00Z";
const passkey = (id: string, label: string) => ({ id, label, created_at: created, last_used_at: null });
const ada: Person = {
  id: "ada",
  name: "Ada",
  workshop_role: "admin",
  suspended: false,
  printer_ids: null,
  access_version: 1,
  sign_ins: [],
  passkeys: [passkey("key1", "Laptop"), passkey("key2", "Phone")],
};
const grace: Person = {
  ...ada,
  id: "grace",
  name: "Grace",
  workshop_role: "user",
  passkeys: [passkey("key3", "Grace's laptop")],
  access_version: 3,
  printer_ids: [],
};
const list = (people = [ada, grace], invites: Invite[] = [], you = "ada") => Response.json({ you, people, invites });

function mount(context: SectionContext, personal = false) {
  const element = document.createElement("settings-people");
  if (!(element instanceof SettingsPeople)) throw new Error("People is not registered");
  element.settings = context;
  element.personal = personal;
  return place(element);
}

const ownPath = "/api/people?scope=self";
const mountPersonal = (context: SectionContext) => mount(context, true);

test("the account inventory is personal and never shows another member", async () => {
  mountPersonal(
    settings(async (url) => {
      if (url === ownPath) return list();
      if (url === "/api/session/hosted-links")
        return Response.json({
          links: [
            { id: "one", provider: "github" },
            { id: "two", provider: "google" },
            { id: "unlabeled", provider: null },
          ],
          fresh_local_proof: false,
        });
      return status(404);
    }),
  );
  const own = within(await screen.findByRole("article", { name: "Ada" }));
  expect((await own.findByRole("link", { name: /This browser/ })).getAttribute("href")).toBe(
    "/settings?view=signed-in-browsers",
  );
  const links = await own.findByRole("list", { name: "Linked accounts" });
  expect(
    within(links)
      .getAllByRole("listitem")
      .map((item) => item.getAttribute("aria-label")),
  ).toEqual(["GitHub", "Google", "Online sign-in"]);
  expect(screen.queryByRole("article", { name: "Grace" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create invite code" })).toBeNull();
});

test("a User can see their own linked accounts", async () => {
  mountPersonal(
    settings(
      async (url) => {
        if (url === ownPath) return list([grace], [], "grace");
        if (url === "/api/session/hosted-links")
          return Response.json({ links: [{ id: "one", provider: "google" }], fresh_local_proof: true });
        return status(404);
      },
      {},
      { role: "user", profile: "grace", version: 3, printer_ids: [] },
    ),
  );
  const own = within(await screen.findByRole("article", { name: "Grace" }));
  const links = within(await own.findByRole("list", { name: "Linked accounts" }));
  expect(own.getByRole("link", { name: "Link GitHub" }).getAttribute("href")).toBe("/settings?view=link-github");
  expect(own.queryByRole("link", { name: "Link Google" })).toBeNull();
  expect(links.getByRole("listitem", { name: "Google" })).toBeInstanceOf(HTMLLIElement);
});

test("a shared browser can read its passkeys but cannot start a credential change", async () => {
  mountPersonal(settings(async (url) => (url === ownPath ? list() : status(404)), {}, undefined, false));
  await screen.findByRole("list", { name: "Ada's passkeys" });
  const browser = within(await screen.findByRole("region", { name: "This browser" }));
  expect(await browser.findAllByRole("time")).toHaveLength(2);
  expect(browser.queryByRole("link")).toBeNull();
  expect(screen.getByRole("note").dataset["code"]).toBe("remembered_required");
  expect(screen.queryByRole("button", { name: /^(Rename|Remove|Add a device|Recovery code)$/ })).toBeNull();
});

test("a late linked-account response cannot follow a different profile", async () => {
  let replaced = false;
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  const context = settings(async (url) => {
    if (url === ownPath) return replaced ? list([grace], [], "grace") : list();
    if (url === "/api/session/hosted-links") {
      if (replaced) return Response.json({ links: [], fresh_local_proof: true });
      started.resolve();
      return late.promise;
    }
    return status(404);
  });
  const people = mountPersonal(context);
  await started.promise;
  replaced = true;
  const session: SectionContext["session"] = {
    epoch: 2,
    access: { role: "user", profile: "grace", version: 3, printer_ids: [] },
  };
  runtime().setSession(session);
  people.settings = { ...context, session };
  late.resolve(Response.json({ links: [{ id: "former", provider: "github" }], fresh_local_proof: true }));
  await screen.findByRole("heading", { name: "Linked accounts" });
  const own = within(await screen.findByRole("article", { name: "Grace" }));
  expect(own.getByRole("heading", { name: "Linked accounts" })).toBeInstanceOf(HTMLHeadingElement);
  expect(own.queryByRole("listitem", { name: "GitHub" })).toBeNull();
  expect(screen.queryByRole("article", { name: "Ada" })).toBeNull();
});

test("linked accounts are absent when Identity is not configured", async () => {
  const read = Promise.withResolvers<void>();
  const people = mountPersonal(
    settings(async (url) => {
      if (url === ownPath) return list();
      if (url === "/api/session/hosted-links") read.resolve();
      return status(404);
    }),
  );
  await read.promise;
  await screen.findByRole("article", { name: "Ada" });
  await people.updateComplete;
  expect(screen.queryByRole("heading", { name: "Linked accounts" })).toBeNull();
});

test("an unreadable linked-account list is not shown as an empty profile", async () => {
  mountPersonal(
    settings(async (url) => {
      if (url === ownPath) return list();
      if (url === "/api/session/hosted-links") return status(503);
      return status(404);
    }),
  );
  const warning = await screen.findByRole("alert");
  expect(warning.dataset["code"]).toBe("linked_accounts_unread");
  expect(screen.queryByRole("list", { name: "Linked accounts" })).toBeNull();
});

const allPrinters = "All local printers, including future printers";

async function chooseRole(value: string) {
  const role = await screen.findByRole("combobox", { name: "Workshop role" });
  fireEvent.change(role, { target: { value } });
}

async function chooseScope(name: string) {
  fireEvent.click(await screen.findByRole("radio", { name }));
}

async function reviewAccess(name = "Grace") {
  await click("Review access");
  return screen.findByRole("alertdialog", { name: `Review access for ${name}` });
}

function advice(element: HTMLElement) {
  const notes = within(element).getAllByRole("note");
  for (const note of notes) expect(note.textContent?.trim().length).toBeGreaterThan(0);
  return notes.map((note) => ({ ...note.dataset }));
}

function reviewedGrants(dialog: HTMLElement) {
  return within(dialog)
    .getAllByRole("group")
    .map((group) => {
      expect(group.textContent?.trim().length).toBeGreaterThan(0);
      return { ...group.dataset };
    });
}

async function saveAccess(name = "Grace") {
  const dialog = await reviewAccess(name);
  fireEvent.click(within(dialog).getByRole("button", { name: "Save access" }));
}

test("Admin edits a versioned User grant only over installed printers", async () => {
  let user = grace;
  let submitted: unknown;
  const context = settings(async (url, init) => {
    if (url === "/api/people") return list([ada, user]);
    if (url === "/api/printers") return Response.json([{ id: "printer-a", name: "Core" }]);
    if (url === "/api/people/grace/access" && typeof init.body === "string") {
      submitted = JSON.parse(init.body);
      user = { ...grace, printer_ids: ["printer-a"], access_version: 4 };
      return status(204);
    }
    return status(404);
  });
  const people = mount(context);
  await click("Change access for Grace");
  await chooseScope("Only these printers");
  fireEvent.click(await screen.findByRole("checkbox", { name: "Core" }));
  people.settings = { ...context, visible: false };
  await people.updateComplete;
  people.settings = context;
  await people.updateComplete;
  expect(screen.getByRole("checkbox", { name: "Core", checked: true })).toBeInstanceOf(HTMLInputElement);
  const dialog = await reviewAccess();
  expect(submitted).toBeUndefined();
  expect(reviewedGrants(dialog)).toEqual([
    { role: "user", scope: "none" },
    { role: "user", scope: "selected" },
  ]);
  expect(advice(dialog)).toContainEqual({ consequence: "hold-work" });
  const proposed = within(dialog).getByRole("group", { name: "Proposed access" });
  expect(within(proposed).getByText("Core").textContent).toBe("Core");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  await people.updateComplete;
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Review access" }));
  expect(submitted).toBeUndefined();
  await saveAccess();
  await screen.findByRole("button", { name: "Change access for Grace" });
  expect(submitted).toEqual({ role: "user", suspended: false, version: 3, printer_ids: ["printer-a"] });
});

test("a release with Printers but no Print queue does not warn about holding work", async () => {
  mount(
    settings(async (url) => (url === "/api/people" ? list() : Response.json([])), {
      installed: [{ id: "printers", settingsSections: [] }],
    }),
  );
  await click("Change access for Grace");
  await chooseRole("suspended");
  const dialog = await reviewAccess();
  expect(advice(dialog)).toContainEqual({ consequence: "suspend" });
  expect(advice(dialog)).not.toContainEqual({ consequence: "hold-work" });
});

test("unlisted assignments and an empty subset require a new choice, never an implicit grant", async () => {
  const writes: unknown[] = [];
  const people = mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, { ...grace, printer_ids: ["gone", "core"] }]);
      if (url === "/api/printers") return Response.json([{ id: "core", name: "Core" }]);
      if (init.method === "PUT" && typeof init.body === "string") writes.push(JSON.parse(init.body));
      return status(204);
    }),
  );
  await click("Change access for Grace");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("printers_missing");
  const review = screen.getByRole("button", { name: "Review access" });
  expect(review).toHaveProperty("disabled", true);
  await click("Choose printers again");
  fireEvent.click(await screen.findByRole("checkbox", { name: "Core", checked: false }));
  await people.updateComplete;
  expect(review).toHaveProperty("disabled", false);
  fireEvent.click(screen.getByRole("checkbox", { name: "Core", checked: true }));
  await people.updateComplete;
  expect(review).toHaveProperty("disabled", true);
  expect(screen.queryByRole("radio", { name: allPrinters, checked: true })).toBeNull();
  await chooseScope("No printers");
  await saveAccess();
  await screen.findByRole("button", { name: "Change access for Grace" });
  expect(writes).toEqual([{ role: "user", version: 3, suspended: false, printer_ids: [] }]);
});

test("a failed refresh cannot authorize selected printers from the previous lookup", async () => {
  const fresh = Promise.withResolvers<Response>();
  const reads = [Response.json([{ id: "core", name: "Core" }]), fresh.promise];
  mount(
    settings(async (url) => {
      if (url === "/api/people") return list([ada, { ...grace, printer_ids: ["core"] }]);
      return reads.shift() ?? status(404);
    }),
  );
  await click("Change access for Grace");
  await screen.findByRole("checkbox", { name: "Core", checked: true });
  await click("Cancel");
  await click("Change access for Grace");
  await screen.findByRole("status");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Review access" })).toHaveProperty("disabled", true);
  fresh.resolve(status(503));
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("printers_unread");
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByRole("button", { name: "Review access" })).toHaveProperty("disabled", true);
});

test("standalone Projects without Printers never looks up printers or grants future printers", async () => {
  const submitted = Promise.withResolvers<unknown>();
  const requests: string[] = [];
  mount(
    settings(
      async (url, init) => {
        requests.push(url);
        if (url === "/api/people") return list([ada, { ...grace, printer_ids: null }]);
        if (url === "/api/people/grace/access" && typeof init.body === "string") {
          submitted.resolve(JSON.parse(init.body));
          return status(204);
        }
        return status(404);
      },
      { installed: [{ id: "projects", settingsSections: [] }] },
    ),
  );
  await click("Change access for Grace");
  expect(screen.getByRole("combobox", { name: "Workshop role" })).toBeInstanceOf(HTMLSelectElement);
  expect(screen.queryByRole("radio")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  const dialog = await reviewAccess();
  expect(within(dialog).getByRole("group", { name: "Proposed access" }).dataset["scope"]).toBeUndefined();
  expect(advice(dialog)).not.toContainEqual({ consequence: "hold-work" });
  await click("Save access");
  expect(await submitted.promise).toEqual({ role: "user", suspended: false, version: 3, printer_ids: [] });
  expect(requests).not.toContainEqual("/api/printers");
});

test("Users see only their own devices and can dismiss a recovery code", async () => {
  mountPersonal(
    settings(
      async (url) => {
        if (url === ownPath) return list([ada, grace], [], "grace");
        if (url === "/api/people/grace/recovery-code")
          return Response.json({ code: "pretend-code", expires_at: null }, { status: 201 });
        return status(404);
      },
      {},
      { role: "user", version: 3, profile: "grace", printer_ids: [] },
    ),
  );
  await click("Recovery code");
  const recovery = await screen.findByRole("status");
  expect(recovery.dataset["code"]).toBe("recovery");
  expect(within(recovery).getByRole("code").textContent).toBe("pretend-code");
  expect(screen.queryByRole("article", { name: "Ada" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Create invite code" })).toBeNull();
  await click("Done");
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
});

test("a failed rename keeps the draft and a successful retry shows the saved passkey", async () => {
  let saved = ada;
  let refused = true;
  mountPersonal(
    settings(async (url) => {
      if (url === ownPath) return list([saved, grace]);
      if (url === "/api/people/passkeys/key2") {
        if (refused) return status(400);
        saved = { ...ada, passkeys: [passkey("key1", "Laptop"), passkey("key2", "Work phone")] };
        return status(204);
      }
      return status(404);
    }),
  );
  const own = await screen.findByRole("list", { name: "Ada's passkeys" });
  expect(screen.queryByRole("list", { name: "Grace's passkeys" })).toBeNull();
  const phone = within(own).getByRole("listitem", { name: "Phone" });
  fireEvent.click(within(phone).getByRole("button", { name: "Rename" }));
  await screen.findByRole("textbox", { name: "Passkey name" });
  enter("Passkey name", "Work phone");
  await submit("Save");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("bad_label");
  const field = screen.getByRole("textbox", { name: "Passkey name" });
  expect(field instanceof HTMLInputElement && field.value).toBe("Work phone");
  refused = false;
  await submit("Save");
  await screen.findByRole("listitem", { name: "Work phone" });
  expect(screen.queryByRole("textbox", { name: "Passkey name" })).toBeNull();
});

test("a confirmed invite withdrawal removes the one-time code even when refreshing fails", async () => {
  setSystemTime(new Date(created));
  const issued = { id: "invite-a", code: "ABCD-EFGH-JKLM", link: null, expires_at: "2026-12-08T12:00:00Z" };
  const invite = { id: issued.id, expires_at: issued.expires_at, created_at: created };
  let open = false;
  let failed = false;
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return failed ? status(503) : list([ada, grace], open ? [invite] : []);
      if (url === "/api/people/invites" && init.method === "POST") {
        open = true;
        return Response.json(issued, { status: 201 });
      }
      if (url === "/api/people/invites/invite-a" && init.method === "DELETE") {
        failed = true;
        return status(204);
      }
      return status(404);
    }),
  );
  await click("Create invite code");
  const shown = await screen.findByRole("status");
  expect(shown.dataset["code"]).toBe("invite");
  expect(within(shown).getByRole("code").textContent).toBe(issued.code);
  await click("Withdraw");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unread");
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Withdraw" })).toBeNull();
});

test("a device-code answer arriving after session loss cannot be shown", async () => {
  const answer = Promise.withResolvers<Response>();
  const requested = Promise.withResolvers<void>();
  const people = mountPersonal(
    settings(async (url) => {
      if (url === ownPath) return list();
      requested.resolve();
      return answer.promise;
    }),
  );
  await click("Add a device");
  await requested.promise;
  runtime().setSession(null);
  await people.updateComplete;
  expect(screen.queryByRole("heading", { name: /Your sign-in/ })).toBeNull();
  answer.resolve(Response.json({ code: "late code", expires_at: created }, { status: 201 }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(screen.queryByRole("status")).toBeNull();
});

test("promotion confirms the named subset and submits only the reviewed version despite a background refresh", async () => {
  const writes: unknown[] = [];
  let target = { ...grace, printer_ids: ["core"] };
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, target]);
      if (url === "/api/printers") return Response.json([{ id: "core", name: "Core" }]);
      if (init.method === "PUT" && typeof init.body === "string") writes.push(JSON.parse(init.body));
      return Response.json({ code: "stale_access" }, { status: 409 });
    }),
  );
  await click("Change access for Grace");
  await screen.findByRole("checkbox", { name: "Core", checked: true });
  await chooseRole("admin");
  const dialog = await reviewAccess();
  expect(reviewedGrants(dialog)).toEqual([
    { role: "user", scope: "selected" },
    { role: "admin", scope: "all" },
  ]);
  const current = within(dialog).getByRole("group", { name: "Current access" });
  expect(within(current).getByText("Core").textContent).toBe("Core");
  expect(advice(dialog).map((note) => note["consequence"])).toEqual([
    "promote",
    "end-sessions",
    "revoke-approvals-and-codes",
    "hold-work",
  ]);
  target = { ...target, name: "Grace Hopper", access_version: 4 };
  const observer = runtime().watch(roster, () => {});
  observer.retry();
  await screen.findByRole("article", { name: "Grace Hopper" });
  observer.unsubscribe();
  expect(writes).toEqual([]);
  await click("Save access");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("stale_access");
  expect(writes).toEqual([{ role: "admin", version: 3, suspended: false }]);
});

test("a grant conflict replaces the old version without replaying changes", async () => {
  let latest = grace;
  const payloads: unknown[] = [];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, latest]);
      if (url === "/api/printers") return Response.json([{ id: "printer-a", name: "Core" }]);
      if (url === "/api/people/grace/access" && typeof init.body === "string") {
        payloads.push(JSON.parse(init.body));
        if (payloads.length > 1) return status(204);
        latest = { ...grace, access_version: 4, printer_ids: ["printer-a"] };
        return Response.json({ code: "stale_access" }, { status: 409 });
      }
      return status(404);
    }),
  );
  await click("Change access for Grace");
  await chooseScope(allPrinters);
  expect(reviewedGrants(await reviewAccess())).toEqual([
    { role: "user", scope: "none" },
    { role: "user", scope: "all" },
  ]);
  await click("Save access");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("stale_access");
  const current = await screen.findByRole("group", { name: "Current access" });
  expect({ ...current.dataset }).toEqual({ role: "user", scope: "selected" });
  await click("Review current access");
  expect(await screen.findByRole("checkbox", { name: "Core", checked: true })).toBeInstanceOf(HTMLInputElement);
  await chooseScope("No printers");
  await saveAccess();
  await screen.findByRole("button", { name: "Change access for Grace" });
  expect(payloads).toEqual([
    { role: "user", version: 3, suspended: false, printer_ids: null },
    { role: "user", version: 4, suspended: false, printer_ids: [] },
  ]);
});

test.each([
  { error: "unavailable", response: status(503) },
  { error: "blank name", response: Response.json([{ id: "core", name: " " }]) },
  {
    error: "ambiguous",
    response: Response.json([
      { id: "core", name: "Core" },
      { id: "core", name: "XL" },
    ]),
  },
])("printer list error ($error) and canceled draft do not broaden a User's grant", async ({ response }) => {
  let saved = false;
  const people = mount(
    settings(async (url) => {
      if (url === "/api/people") return list();
      if (url === "/api/session/hosted-links") return status(404);
      if (url === "/api/printers") return response;
      if (url === "/api/people/grace/access") saved = true;
      return status(503);
    }),
  );
  await click("Change access for Grace");
  await chooseScope("Only these printers");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("printers_unread");
  expect(screen.getByRole("button", { name: "Review access" })).toHaveProperty("disabled", true);
  const role = screen.getByRole("combobox", { name: "Workshop role" });
  fireEvent.change(role, { target: { value: "admin" } });
  await people.updateComplete;
  expect(screen.queryByRole("radio")).toBeNull();
  await click("Cancel");
  await screen.findByRole("button", { name: "Change access for Grace" });
  expect(saved).toBe(false);
});

test.each([
  { http: 409, code: "last_admin" },
  { http: 403, code: "access_denied" },
])("$code retires the refused self suspension and rechecks the roster", async ({ http, code }) => {
  const reads = [list(), list([ada, { ...grace, name: "Grace Hopper" }])];
  mount(
    settings(async (url) => {
      if (url === "/api/people") return reads.shift() ?? status(503);
      return Response.json({ code: "last_admin" }, { status: http });
    }),
  );
  await click("Change access for Ada");
  await chooseRole("suspended");
  await saveAccess("Ada");
  const alert = await screen.findByRole("alert");
  expect(alert.dataset["code"]).toBe(code);
  if (code === "last_admin")
    expect(advice(alert)).toEqual([{ consequence: "last-admin" }, { recovery: "another-admin" }]);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await click("Back");
  await screen.findByRole("article", { name: "Grace Hopper" });
  expect(screen.queryByRole("combobox")).toBeNull();
});

test("an unconfirmed suspension retires the draft until People has been checked", async () => {
  let posted: unknown;
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list();
      if (url === "/api/printers") return Response.json([]);
      if (url === "/api/people/grace/access" && typeof init.body === "string") {
        posted = JSON.parse(init.body);
        throw new Error("Disconnected");
      }
      return status(404);
    }),
  );
  await click("Change access for Grace");
  const role = screen.getByRole("combobox", { name: "Workshop role" });
  fireEvent.change(role, { target: { value: "suspended" } });
  const dialog = await reviewAccess();
  expect(reviewedGrants(dialog)).toEqual([
    { role: "user", scope: "none" },
    { role: "suspended", scope: "none" },
  ]);
  expect(advice(dialog).map((note) => note["consequence"])).toEqual([
    "suspend",
    "end-sessions",
    "revoke-approvals-and-codes",
    "hold-work",
  ]);
  await click("Save access");
  const warning = await screen.findByRole("alert");
  expect(warning.dataset["code"]).toBe("access_unconfirmed");
  expect(advice(warning)).toEqual([
    { consequence: "access-may-have-changed" },
    { consequence: "no-automatic-retry" },
    { recovery: "check-people" },
  ]);
  expect(screen.queryByRole("combobox")).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await click("Check People");
  await click("Change access for Grace");
  expect(await screen.findByRole("combobox")).toHaveProperty("value", "user");
  expect(posted).toEqual({ role: "user", suspended: true, version: 3, printer_ids: [] });
});

test.each([503, 409, 200])("an unexpected %i locks out writes until a successful, explicit read", async (http) => {
  const writes: unknown[] = [];
  const reread = Promise.withResolvers<Response>();
  const reads = [list(), reread.promise, list([ada, { ...grace, workshop_role: "admin", access_version: 4 }])];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return reads.shift() ?? status(503);
      if (url === "/api/printers") return Response.json([]);
      if (init.method === "PUT" && typeof init.body === "string") writes.push(JSON.parse(init.body));
      return Response.json({ code: "unexpected" }, { status: http });
    }),
  );
  await click("Change access for Grace");
  await chooseRole("admin");
  const dialog = await reviewAccess();
  const save = within(dialog).getByRole("button", { name: "Save access" });
  fireEvent.click(save);
  fireEvent.click(save);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("access_unconfirmed");
  expect(reads).toHaveLength(2);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  await click("Check People");
  await screen.findByRole("status");
  expect(screen.queryByRole("article")).toBeNull();
  reread.resolve(status(503));
  await screen.findByRole("button", { name: "Check People" });
  expect(screen.getAllByRole("alert").map((alert) => alert.dataset["code"])).toEqual(["access_unconfirmed", "unread"]);
  expect(screen.queryByRole("combobox")).toBeNull();
  await click("Check People");
  await click("Change access for Grace");
  expect(await screen.findByRole("combobox")).toHaveProperty("value", "admin");
  fireEvent.click(save);
  expect(writes).toEqual([{ role: "admin", version: 3, suspended: false }]);
});

test("an uncertain self change warns about session loss before Check People returns to sign-in", async () => {
  const reads = [list(), status(401)];
  const destination = await signInReturn("/settings", async () => {
    mount(settings(async (url) => (url === "/api/people" ? (reads.shift() ?? status(503)) : status(502))));
    await click("Change access for Ada");
    await chooseRole("suspended");
    await saveAccess("Ada");
    const warning = await screen.findByRole("alert");
    expect(advice(warning)).toEqual([
      { consequence: "access-may-have-changed" },
      { consequence: "may-be-signed-out" },
      { consequence: "no-automatic-retry" },
      { recovery: "check-people" },
    ]);
    await click("Check People");
  });
  expect(destination).toBe("/login?next=%2Fsettings");
  expect(screen.queryByRole("article")).toBeNull();
});

test("a 401 while confirming a grant closes the review and returns to sign-in", async () => {
  const destination = await signInReturn("/settings", async () => {
    mount(settings(async (url) => (url === "/api/people" ? list() : status(401))));
    await click("Change access for Grace");
    await chooseRole("admin");
    await saveAccess();
  });
  expect(destination).toBe("/login?next=%2Fsettings");
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("losing authority during a save dismisses the modal and ignores the late response", async () => {
  const pending = Promise.withResolvers<Response>();
  const people = mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list();
      if (init.method === "PUT") return pending.promise;
      return Response.json([]);
    }),
  );
  await click("Change access for Grace");
  await chooseRole("admin");
  await saveAccess();
  await screen.findByRole("button", { name: "Saving…" });
  runtime().setSession(null);
  await people.updateComplete;
  pending.resolve(status(503));
  await people.updateComplete;
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("article")).toBeNull();
});

test.each([
  ["admin", { role: "admin", version: 3, suspended: false }],
  ["user", { role: "user", version: 3, suspended: false, printer_ids: [] }],
] as const)("restoring a suspended profile as %s sends an explicit new grant", async (role, expected) => {
  const submitted = Promise.withResolvers<unknown>();
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, { ...grace, suspended: true, printer_ids: null }]);
      if (url === "/api/printers") return Response.json([]);
      if (url === "/api/people/grace/access" && typeof init.body === "string") {
        submitted.resolve(JSON.parse(init.body));
        return status(204);
      }
      return status(404);
    }),
  );
  await click("Change access for Grace");
  expect(screen.getByRole("button", { name: "Review access" })).toHaveProperty("disabled", true);
  await chooseRole(role);
  if (role === "user") {
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
    expect(screen.getByRole("button", { name: "Review access" })).toHaveProperty("disabled", true);
    await chooseScope("No printers");
  }
  const dialog = await reviewAccess();
  expect(advice(dialog).map((note) => note["consequence"])).toEqual(["restore", role, "fresh-sign-in"]);
  await click("Save access");
  expect(await submitted.promise).toEqual(expected);
});

test("saving changes to your own access requires sign-in again", async () => {
  const next = "/settings#people";
  const destination = await signInReturn(next, async () => {
    mount(
      settings(async (url, init) => {
        if (url === "/api/people") return list();
        if (url === "/api/people/ada/access" && init.method === "PUT") return status(204);
        return status(404);
      }),
    );
    await click("Change access for Ada");
    await chooseRole("user");
    await chooseScope("No printers");
    const dialog = await reviewAccess("Ada");
    expect(advice(dialog).map((note) => note["consequence"])).toEqual([
      "demote",
      "end-own-sessions",
      "revoke-approvals-and-codes",
      "hold-work",
    ]);
    await click("Save access");
  });
  expect(destination).toBe("/login?next=%2Fsettings");
});

test("an expired People read does not reveal an unverified roster", async () => {
  const destination = await signInReturn("/settings", async () => {
    mount(settings(async () => list([ada, grace], [], "different-profile")));
  });
  expect(destination).toBe("/login?next=%2Fsettings");
  expect(screen.queryByRole("article", { name: "Ada" })).toBeNull();
});

test("a device code requires fresh sign-in when the API refuses it", async () => {
  mountPersonal(settings(async (url) => (url === ownPath ? list() : status(403))));
  await click("Add a device");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("fresh_sign_in");
  expect(screen.queryByRole("status")).toBeNull();
});

test.each(["Rename", "Remove"] as const)("a refused passkey %s explains how to get fresh proof", async (action) => {
  const writes: (string | undefined)[] = [];
  mountPersonal(
    settings(async (url, init) => {
      if (url === ownPath) return list();
      if (url === "/api/people/passkeys/key2") {
        writes.push(init.method);
        return status(403);
      }
      return status(404);
    }),
  );
  const phone = within(await screen.findByRole("listitem", { name: "Phone" }));
  fireEvent.click(phone.getByRole("button", { name: action }));
  if (action === "Rename") {
    await screen.findByRole("textbox", { name: "Passkey name" });
    enter("Passkey name", "Travel key");
    await submit("Save");
  } else {
    const question = within(await screen.findByRole("alertdialog", { name: "Remove Phone?" }));
    fireEvent.click(question.getByRole("button", { name: "Remove" }));
  }
  const reason = await screen.findByRole("alert");
  expect(reason.dataset["code"]).toBe("fresh_sign_in");
  expect(writes).toEqual([action === "Rename" ? "PATCH" : "DELETE"]);
});

test("a device code from the caller's profile is shown once and is not returned by the roster", async () => {
  const code = "DEVICE-FIXTURE";
  const people = mountPersonal(
    settings(async (url, init) => {
      if (url === ownPath) return list();
      if (url === "/api/people/device-code" && init.method === "POST")
        return Response.json({ code, expires_at: created }, { status: 201 });
      return status(404);
    }),
  );
  await click("Add a device");
  const shown = await screen.findByRole("status");
  expect(shown.dataset["code"]).toBe("device");
  expect(within(shown).getByRole("code").textContent).toBe(code);
  people.remove();
  document.body.append(people);
  await screen.findByRole("article", { name: "Ada" });
  expect(screen.queryByRole("status")).toBeNull();
});

test.each([
  { button: "Create invite code", path: "/api/people/invites", expected: "unread_invite" },
  { button: "Add a device", path: "/api/people/device-code", expected: "unread_code" },
])("a malformed creation reply from $path does not reveal any code", async ({ button, path, expected }) => {
  setSystemTime(new Date("2026-11-30T12:00:00Z"));
  const open: Invite[] = [];
  const personal = expected === "unread_code";
  mount(
    settings(async (url, init) => {
      if (url === (personal ? ownPath : "/api/people")) return list([ada, grace], open);
      if (url !== path || init.method !== "POST") return status(404);
      if (expected === "unread_invite") open.push({ id: "made", created_at: created, expires_at: created });
      return Response.json({ expires_at: created }, { status: 201 });
    }),
    personal,
  );
  await click(button);
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(expected);
  expect(screen.queryByRole("status")).toBeNull();
  if (expected === "unread_invite") await screen.findByRole("button", { name: "Withdraw" });
});

test("an invite that disappeared after an unconfirmed withdrawal no longer exposes its one-time code", async () => {
  setSystemTime(new Date(created));
  const invite = { id: "invite-a", expires_at: "2026-12-08T12:00:00Z", created_at: created };
  let open = false;
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, grace], open ? [invite] : []);
      if (url === "/api/people/invites" && init.method === "POST") {
        open = true;
        return Response.json({ ...invite, code: "JOIN-FIXTURE", link: null }, { status: 201 });
      }
      if (url === "/api/people/invites/invite-a" && init.method === "DELETE") {
        open = false;
        throw new TypeError("Disconnected");
      }
      return status(404);
    }),
  );
  await click("Create invite code");
  expect((await screen.findByRole("status")).dataset["code"]).toBe("invite");
  await click("Withdraw");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("withdraw_unconfirmed");
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(screen.queryByRole("article", { name: "Invite code" })).toBeNull();
});

test("a lost invite response refreshes the roster without inventing a code", async () => {
  setSystemTime(new Date(created));
  let invites: Invite[] = [];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, grace], invites);
      if (url === "/api/people/invites" && init.method === "POST") {
        invites = [{ id: "invite-uncertain", created_at: created, expires_at: "2026-12-08T12:00:00Z" }];
        throw new Error("Disconnected");
      }
      return status(404);
    }),
  );
  await click("Create invite code");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("invite_unconfirmed");
  await screen.findByRole("article", { name: "Invite code" });
  expect(screen.queryByRole("status")).toBeNull();
});

async function reviewRemoval(name = "Grace") {
  const row = within(await screen.findByRole("article", { name }));
  fireEvent.click(row.getByRole("button", { name: "Remove" }));
  return within(await screen.findByRole("alertdialog", { name: `Remove ${name}?` }));
}

async function removeProfile(name = "Grace") {
  const dialog = await reviewRemoval(name);
  fireEvent.click(dialog.getByRole("button", { name: "Remove" }));
  await waitForElementToBeRemoved(() => screen.queryByRole("alertdialog"));
}

test.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  "an invalid version %d cannot be reviewed for removal",
  async (version) => {
    mount(settings(async () => list([ada, { ...grace, access_version: version }])));
    expect((await screen.findByRole("alert")).dataset["code"]).toBe("unread");
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  },
);

test("confirmation sends the reviewed ID and version even after the roster changes underneath it", async () => {
  let target = grace;
  const deletes: [string, RequestInit["body"]][] = [];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return list([ada, target]);
      if (init.method !== "DELETE") return status(404);
      deletes.push([url, init.body]);
      target = { ...target, workshop_role: "admin", printer_ids: null, access_version: 5 };
      return Response.json({ code: "stale_access" }, { status: 409 });
    }),
  );
  const dialog = await reviewRemoval();
  target = { ...grace, name: "Grace Hopper", access_version: 4 };
  const observer = runtime().watch(roster, () => {});
  observer.retry();
  await screen.findByRole("article", { name: "Grace Hopper" });
  observer.unsubscribe();
  expect(deletes).toEqual([]);
  fireEvent.click(dialog.getByRole("button", { name: "Remove" }));
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("stale_access");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  await click("Review current access");
  const role = await screen.findByRole("combobox", { name: "Workshop role" });
  expect(role instanceof HTMLSelectElement && role.value).toBe("admin");
  expect(deletes).toEqual([["/api/people/grace?version=3", undefined]]);
});

test("a stale refusal cannot reopen cached access while checking or after a failed read", async () => {
  const refresh = Promise.withResolvers<Response>();
  const writes: string[] = [];
  let updated = false;
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") {
        if (!writes.length) return list();
        return updated ? list([ada, { ...grace, access_version: 8, printer_ids: ["core"] }]) : refresh.promise;
      }
      if (init.method !== "DELETE") return status(404);
      writes.push(url);
      return Response.json({ code: "stale_access" }, { status: 409 });
    }),
  );
  await removeProfile();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("stale_access");
  expect(screen.queryByRole("button", { name: "Review current access" })).toBeNull();
  refresh.resolve(status(503));
  await screen.findByRole("button", { name: "Check People" });
  expect(screen.queryByRole("button", { name: "Back to People" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  updated = true;
  await click("Check People");
  await click("Back to People");
  await removeProfile();
  expect(writes).toEqual(["/api/people/grace?version=3", "/api/people/grace?version=8"]);
});

test.each([204, 404])("a %i retires the profile even if the follow-up read fails", async (response) => {
  let removed = false;
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return removed ? status(503) : list([ada, { ...grace, access_version: 0 }]);
      if (url !== "/api/people/grace?version=0" || init.method !== "DELETE") return status(403);
      removed = true;
      return status(response);
    }),
  );
  await removeProfile();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unread");
  expect(screen.queryByRole("article", { name: "Grace" })).toBeNull();
});

test.each([
  { status: 409, code: "last_admin" },
  { status: 403, code: "removal_denied" },
])("a $code refusal closes the question and leaves the profile intact", async ({ status: httpStatus, code }) => {
  mount(
    settings(async (url) => {
      if (url === "/api/people") return list();
      return Response.json({ code: "last_admin" }, { status: httpStatus });
    }),
  );
  await removeProfile("Ada");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(code);
  await click("Back");
  await screen.findByRole("article", { name: "Ada" });
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("an expired session on removal dismisses the question and returns to sign-in", async () => {
  const destination = await signInReturn("/settings", async () => {
    mount(settings(async (url) => (url === "/api/people" ? list() : status(401))));
    await removeProfile();
  });
  expect(destination).toBe("/login?next=%2Fsettings");
});

test.each(["lost", "503", "unknown conflict"])("%s requires Check People before another review", async (reply) => {
  const deletes: string[] = [];
  const reread = Promise.withResolvers<Response>();
  const reads = [list(), reread.promise, list([ada, { ...grace, access_version: 4 }]), list([ada])];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return reads.shift() ?? status(503);
      if (init.method !== "DELETE") return status(404);
      deletes.push(url);
      if (deletes.length > 1) return status(204);
      if (reply === "lost") throw new TypeError("Connection lost");
      if (reply === "503") return status(503);
      return Response.json({ code: "unexpected" }, { status: 409 });
    }),
  );
  await removeProfile();
  const warning = await screen.findByRole("alert");
  expect(warning.dataset["code"]).toBe("removal_unconfirmed");
  expect(advice(warning)).toEqual([
    { consequence: "removal-may-have-completed" },
    { consequence: "no-automatic-retry" },
    { recovery: "check-people" },
  ]);
  expect(reads).toHaveLength(3);
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  await click("Check People");
  await screen.findByRole("status");
  expect(screen.queryByRole("article", { name: "Grace" })).toBeNull();
  reread.resolve(status(503));
  await waitFor(() =>
    expect(screen.getAllByRole("alert").map((alert) => alert.dataset["code"])).toEqual([
      "removal_unconfirmed",
      "unread",
    ]),
  );
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Change access for Grace" })).toBeNull();
  await click("Check People");
  await screen.findByRole("article", { name: "Grace" });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(deletes).toEqual(["/api/people/grace?version=3"]);
  await removeProfile();
  expect(screen.queryByRole("article", { name: "Grace" })).toBeNull();
  expect(deletes).toEqual(["/api/people/grace?version=3", "/api/people/grace?version=4"]);
});

test("an unchanged authoritative answer allows a new review, not a replay of the old one", async () => {
  const reread = Promise.withResolvers<Response>();
  const deletes: string[] = [];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return deletes.length ? reread.promise : list();
      if (init.method === "DELETE") deletes.push(url);
      return status(502);
    }),
  );
  await removeProfile();
  await click("Check People");
  await screen.findByRole("status");
  expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  reread.resolve(list());
  const dialog = await reviewRemoval();
  const closed = waitForElementToBeRemoved(() => screen.queryByRole("alertdialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await closed;
  expect(deletes).toEqual(["/api/people/grace?version=3"]);
});

test("Check People accepts a lost reply's committed removal without resending it", async () => {
  const deletes: string[] = [];
  mount(
    settings(async (url, init) => {
      if (url === "/api/people") return deletes.length ? list([ada]) : list();
      if (init.method === "DELETE") deletes.push(url);
      throw new TypeError("Connection lost");
    }),
  );
  await removeProfile();
  await click("Check People");
  await screen.findByRole("article", { name: "Ada" });
  expect(screen.queryByRole("article", { name: "Grace" })).toBeNull();
  expect(deletes).toEqual(["/api/people/grace?version=3"]);
});

test("a profile owner can cancel removal, then remove a spare passkey, but cannot remove their last one", async () => {
  let own = ada;
  let removed = false;
  const people = mountPersonal(
    sectionSettings(async (url, init) => {
      if (url === ownPath) return list([own, grace]);
      if (url === "/api/session/browsers") {
        const spare = { ...current, id: "20000000-0000-4000-8000-000000000002", label: "Phone" };
        return Response.json({ current, others: removed ? [] : [spare] });
      }
      if (url !== "/api/people/passkeys/key2" || init.method !== "DELETE") return status(404);
      removed = true;
      own = { ...ada, passkeys: [passkey("key1", "Laptop")] };
      return status(204);
    }),
  );
  await screen.findByRole("list", { name: "Ada's passkeys" });
  const browsers = within(await screen.findByRole("region", { name: "Signed-in browsers" }));
  expect(await browsers.findAllByRole("link")).toHaveLength(2);
  const keys = () => within(screen.getByRole("list", { name: "Ada's passkeys" }));
  const removePhone = () =>
    within(keys().getByRole("listitem", { name: "Phone" })).getByRole("button", { name: "Remove" });
  const question = () => within(screen.getByRole("alertdialog", { name: "Remove Phone?" }));
  fireEvent.click(removePhone());
  await people.updateComplete;
  fireEvent.click(question().getByRole("button", { name: "Cancel" }));
  await people.updateComplete;
  expect(removed).toBe(false);
  fireEvent.click(removePhone());
  await people.updateComplete;
  fireEvent.click(question().getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(keys().queryByRole("listitem", { name: "Phone" }) === null).toBe(true));
  expect(keys().queryByRole("button", { name: "Remove" })).toBeNull();
  await waitFor(() => expect(browsers.queryAllByRole("link")).toHaveLength(1));
  expect(browsers.getByRole("link", { name: /This browser/ }).getAttribute("href")).toBe(
    "/settings?view=signed-in-browsers",
  );
  expect(removed).toBe(true);
});

test("a conflicting passkey removal preserves the key and specific refusal", async () => {
  mountPersonal(
    settings(async (url, init) => {
      if (url === ownPath) return list();
      if (url === "/api/people/passkeys/key2" && init.method === "DELETE") return status(409);
      return status(404);
    }),
  );
  const row = await screen.findByRole("listitem", { name: "Phone" });
  fireEvent.click(within(row).getByRole("button", { name: "Remove" }));
  const dialog = within(await screen.findByRole("alertdialog", { name: "Remove Phone?" }));
  fireEvent.click(dialog.getByRole("button", { name: "Remove" }));
  expect((await dialog.findByRole("alert")).dataset["code"]).toBe("last_passkey");
  await click("Cancel");
  expect(await screen.findByRole("listitem", { name: "Phone" })).toBe(row);
});

test("a passkey confirmed gone does not come back when refreshing the list fails", async () => {
  let removed = false;
  mountPersonal(
    settings(async (url, init) => {
      if (url === ownPath) return removed ? status(503) : list();
      if (url === "/api/people/passkeys/key2" && init.method === "DELETE") {
        removed = true;
        return status(204);
      }
      return status(404);
    }),
  );
  const spare = await screen.findByRole("listitem", { name: "Phone" });
  fireEvent.click(within(spare).getByRole("button", { name: "Remove" }));
  fireEvent.click(
    within(await screen.findByRole("alertdialog", { name: "Remove Phone?" })).getByRole("button", { name: "Remove" }),
  );
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unread");
  const keys = within(screen.getByRole("list", { name: "Ada's passkeys" }));
  expect(keys.getAllByRole("listitem").map((row) => row.getAttribute("aria-label"))).toEqual(["Laptop"]);
});
