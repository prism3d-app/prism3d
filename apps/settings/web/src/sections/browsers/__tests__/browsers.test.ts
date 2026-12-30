import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import type { SectionContext } from "../../../../../../../shared/web/src/settings";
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
import type { Browser, BrowserList } from "../api";
import { SettingsBrowsers } from "../section";
import { current } from "./fixture";

afterEach(cleanup);

const path = "/api/session/browsers";
const next = "/settings?view=signed-in-browsers";
const synced: Browser = { ...current, id: "20000000-0000-4000-8000-000000000002", created_at: "2026-12-20T09:00:00Z" };
const shared: Browser = {
  id: "30000000-0000-4000-8000-000000000003",
  label: "Workshop key",
  mode: "shared",
  created_at: "2026-12-20T13:00:00Z",
  deadline: "2026-12-20T13:15:00Z",
};
const list: BrowserList = { current, others: [synced, shared] };
const user = { role: "user", profile: "ada", version: 1, printer_ids: null } as const;

function mount(context: SectionContext, summary = false) {
  const element = new SettingsBrowsers();
  element.settings = context;
  element.summary = summary;
  return place(element);
}

function fixture(read: () => Response, write: (init: RequestInit) => Promise<Response>) {
  return settings(
    async (url, init) => {
      if (url === path && !init.method) return read();
      if (url === `${path}/revoke` && init.method === "POST") return write(init);
      return status(404);
    },
    {},
    user,
  );
}

async function askOne(label = synced.label) {
  const row = await screen.findByRole("listitem", { name: label });
  fireEvent.click(within(row).getByRole("button", { name: "Sign out" }));
  return within(await screen.findByRole("alertdialog"));
}

async function signOutOne() {
  const dialog = await askOne();
  fireEvent.click(dialog.getByRole("button", { name: "Sign out that browser" }));
}

async function signOutAll() {
  await click("Sign out of all other browsers");
  await click("Sign out other browsers");
}

test("a personal summary links both entries to a self-only bookmark without any management IDs", async () => {
  const section = mount(
    settings(async () => Response.json({ current, others: [synced] })),
    true,
  );
  const entries = await screen.findAllByRole("link");
  expect(entries.map((link) => link.getAttribute("href"))).toEqual([next, next]);
  expect(screen.queryByRole("button")).toBeNull();
  for (const row of [current, synced]) expect(section.textContent).not.toContain(row.id);
});

test("a shared browser never exposes other sessions, even if included in the answer", async () => {
  const section = mount(settings(async () => Response.json({ current: shared, others: [synced] }), {}, user, false));
  const row = await screen.findByRole("listitem", { name: "This browser" });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(
    within(row)
      .getAllByRole("time")
      .map((time) => time.getAttribute("datetime")),
  ).toEqual([shared.created_at, shared.deadline]);
  expect(section.textContent).not.toContain(synced.label);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

test("no private browser read or list under Home Assistant", async () => {
  const requests: string[] = [];
  const section = mount(
    settings(
      async (url) => {
        requests.push(url);
        return Response.json(list);
      },
      { ingressPath: "/api/hassio_ingress/example" },
    ),
  );
  await section.updateComplete;
  expect(screen.queryByRole("region")).toBeNull();
  expect(requests).toEqual([]);
});

test("a late browser list cannot replace the next profile's view", async () => {
  const late = Promise.withResolvers<Response>();
  const context = settings(async () =>
    runtime().session?.epoch === 1 ? late.promise : Response.json({ current: shared, others: [] }),
  );
  const section = mount(context);
  expect((await screen.findByRole("status")).dataset["code"]).toBe("loading");
  expect(screen.queryByRole("button")).toBeNull();
  const session = { epoch: 2, access: { ...user, profile: "grace" } };
  runtime().setSession(session);
  section.settings = { ...context, session };
  await screen.findByRole("listitem", { name: "This browser" });
  late.resolve(Response.json(list));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.queryByRole("button")).toBeNull();
});

test.each([
  { reason: "unknown mode", answer: { ...list, current: { ...current, mode: "unknown" } } },
  { reason: "duplicate", answer: { current, others: [synced, synced] } },
  { reason: "current included", answer: { current, others: [synced, current] } },
  { reason: "invalid deadline", answer: { current, others: [{ ...shared, deadline: "not a date" }] } },
  { reason: "unverified personal mode", answer: list, remembered: false },
])("$reason prevents actions until a valid read", async ({ answer, remembered }) => {
  let body: unknown = answer;
  mount(settings(async () => Response.json(body), {}, user, remembered));
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("browsers_unread");
  expect(screen.queryByRole("listitem")).toBeNull();
  body = { current: shared, others: [] };
  await click("Try again");
  await screen.findByRole("listitem", { name: "This browser" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

test("only the confirmed session ends, not another browser using the same passkey", async () => {
  const writes: RequestInit[] = [];
  mount(
    fixture(
      () => Response.json(writes.length ? { current, others: [shared] } : list),
      async (init) => {
        writes.push(init);
        return status(204);
      },
    ),
  );
  const here = within(await screen.findByRole("listitem", { name: "This browser" }));
  expect(here.queryByRole("button")).toBeNull();
  const dialog = await askOne();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(writes).toHaveLength(0);
  await signOutOne();
  expect((await screen.findByRole("status")).dataset["code"]).toBe("signed_out_one");
  await screen.findByRole("listitem", { name: shared.label });
  expect(screen.queryByRole("listitem", { name: synced.label })).toBeNull();
  expect(writes.map(({ body }) => JSON.parse(String(body)))).toEqual([
    { current: current.id, scope: "one", id: synced.id },
  ]);
  const headers = new Headers(writes[0]?.headers);
  expect(headers.get("Content-Type")).toBe("application/json");
  expect(headers.get("X-Prism3D-Session-Action")).toBe("sign-out-others");
});

test("a changed list requires another review and never signs out an unseen browser", async () => {
  const requests: unknown[] = [];
  const newSession: Browser = { ...synced, id: "40000000-0000-4000-8000-000000000004", label: "New key" };
  let active = list;
  mount(
    fixture(
      () => Response.json(active),
      async ({ body }) => {
        requests.push(JSON.parse(String(body)));
        if (requests.length === 1) {
          active = { current, others: [newSession] };
          return Response.json({ code: "browser_list_changed" }, { status: 409 });
        }
        active = { current, others: [] };
        return status(204);
      },
    ),
  );
  await signOutAll();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("changed");
  await screen.findByRole("listitem", { name: newSession.label });
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(requests).toEqual([{ current: current.id, scope: "all", ids: [synced.id, shared.id] }]);
  await signOutAll();
  expect((await screen.findByRole("status")).dataset["code"]).toBe("signed_out_all");
  await screen.findByRole("listitem", { name: "This browser" });
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.queryByRole("button")).toBeNull();
  expect(requests[1]).toEqual({ current: current.id, scope: "all", ids: [newSession.id] });
});

test("a fresh-proof refusal leaves the list intact without displaying an untrusted server error", async () => {
  const untrusted = "fixture-provider-internal-diagnostic";
  const section = mount(
    fixture(
      () => Response.json(list),
      async () => Response.json({ code: "fresh_sign_in", error: untrusted }, { status: 403 }),
    ),
  );
  await signOutOne();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("fresh_sign_in");
  expect(section.textContent).not.toContain(untrusted);
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(screen.queryByRole("status")).toBeNull();
});

test("a rejected action is not mistaken for expired passkey proof", async () => {
  mount(
    fixture(
      () => Response.json(list),
      async () => Response.json({ code: "invalid_action" }, { status: 403 }),
    ),
  );
  await signOutOne();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unconfirmed");
  await screen.findByRole("listitem", { name: synced.label });
});

test("a lost reply refreshes instead of replaying the write or claiming success", async () => {
  let writes = 0;
  mount(
    fixture(
      () => Response.json(writes ? { current, others: [] } : list),
      async () => {
        writes++;
        throw new Error("Connection dropped");
      },
    ),
  );
  await signOutAll();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unconfirmed");
  await screen.findByRole("listitem", { name: "This browser" });
  expect(screen.queryByRole("button")).toBeNull();
  expect(writes).toBe(1);
});

test("a failed refresh cannot bring back a signed-out browser", async () => {
  let changed = false;
  mount(
    fixture(
      () => (changed ? status(503) : Response.json(list)),
      async () => {
        changed = true;
        return status(204);
      },
    ),
  );
  await signOutOne();
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("browsers_unread");
  expect(screen.queryByRole("listitem", { name: synced.label })).toBeNull();
  expect(screen.queryByRole("button", { name: /Sign out/ })).toBeNull();
});

test.each(["read", "write"])("an expired %s clears the private list and returns to its bookmark", async (action) => {
  const destination = await signInReturn(next, async () => {
    mount(
      fixture(
        () => (action === "read" ? status(401) : Response.json(list)),
        async () => status(401),
      ),
    );
    if (action === "write") await signOutAll();
  });
  expect(destination).toBe("/login?next=%2Fsettings%3Fview%3Dsigned-in-browsers");
  expect(screen.queryByRole("region")).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("a pending sign-out cannot be submitted twice or follow a replaced session", async () => {
  const result = Promise.withResolvers<Response>();
  const writes: unknown[] = [];
  const context = fixture(
    () => Response.json(list),
    async ({ body }) => {
      writes.push(JSON.parse(String(body)));
      return result.promise;
    },
  );
  mount(context);
  await signOutAll();
  const pending = await screen.findByRole("button", { name: "Signing out…" });
  expect(pending.hasAttribute("disabled")).toBe(true);
  fireEvent.click(pending);
  await click("Cancel");
  expect(screen.getByRole("alertdialog")).toBeInstanceOf(HTMLDialogElement);
  runtime().setSession(null);
  await waitFor(() => expect(screen.queryByRole("region")).toBeNull());
  result.resolve(status(204));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
  expect(writes).toHaveLength(1);
});
