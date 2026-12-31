import { afterEach, expect, test } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { within } from "@testing-library/dom";
import { cleanup, click, place, runtime, screen, settings, status } from "../../sign-in/__tests__/fixture";
import type { LocalSettingsSection } from "../../sign-in/session";
import "../linked-accounts";

const path = "/api/session/hosted-links";
const google = { id: "11111111-1111-4111-8111-111111111111", provider: "google" };
const github = { id: "22222222-2222-4222-8222-222222222222", provider: "github" };
const target = `${path}/${google.id}`;

afterEach(cleanup);

function open(
  remove: (url: string, request: RequestInit) => Promise<Response>,
  proof = { fresh: true, remembered: true },
) {
  let links = [google, github];
  const element = document.createElement("settings-linked-accounts") as LocalSettingsSection;
  const context = settings(
    async (url, request) => {
      if (url === path) return Response.json({ links, fresh_local_proof: proof.fresh });
      return remove(url, request);
    },
    {},
    undefined,
    proof.remembered,
  );
  element.settings = context;
  place(element);
  return {
    removeGoogle() {
      links = [github];
    },
    replaceVisit() {
      const session = { ...context.session, epoch: context.session.epoch + 1 };
      runtime().setSession(session);
      element.settings = { ...context, session };
    },
  };
}

async function question() {
  await click("Disconnect Google");
  return screen.getByRole("alertdialog", { name: "Disconnect Google?" });
}

test("a confirmation disconnects only the reviewed link and refreshes the current profile", async () => {
  const pending = Promise.withResolvers<Response>();
  const writes: string[] = [];
  const list = open(async (url, request) => {
    expect(request.method).toBe("DELETE");
    expect(request.mode).toBe("same-origin");
    expect(request.credentials).toBe("same-origin");
    expect(request.redirect).toBe("error");
    expect(new Headers(request.headers).get("X-Prism3D-Hosted-Action")).toBe("browser");
    expect(new Headers(request.headers).get("X-Filament-If-Profile")).toBe("ada");
    expect(request.body).toBeUndefined();
    writes.push(url);
    return pending.promise;
  });
  const session = runtime().session;
  await question();
  expect(writes).toEqual([]);
  await click("Cancel");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Disconnect Google" }));
  const dialog = await question();
  within(dialog).getByRole("button", { name: "Disconnect" }).click();
  await setImmediate();
  expect(writes).toEqual([target]);
  expect(within(dialog).getByRole<HTMLButtonElement>("button", { name: "Disconnecting…" }).disabled).toBe(true);
  expect(screen.getByRole("listitem", { name: "Google", hidden: true })).toBeTruthy();
  list.removeGoogle();
  pending.resolve(Response.json({ ended_browsers: 1 }));
  expect((await screen.findByRole("status")).dataset["code"]).toBe("disconnected");
  expect(await screen.findByRole("listitem", { name: "GitHub" })).toBeTruthy();
  expect(screen.queryByRole("listitem", { name: "Google" })).toBeNull();
  expect(document.activeElement?.hasAttribute("data-disconnect-result")).toBe(true);
  expect(runtime().session).toBe(session);
});

test.each([
  { fresh: false, remembered: true },
  { fresh: true, remembered: false },
])("without recent local proof on a personal browser, offer recovery instead of a write (%j)", async (proof) => {
  open(async () => {
    throw new Error("Unexpected write");
  }, proof);
  await screen.findByRole("listitem", { name: "Google" });
  expect(screen.queryByRole("button", { name: "Disconnect Google" })).toBeNull();
  expect(screen.getByRole("link", { name: "Regain access" }).getAttribute("href")).toBe("/help/help/regain-access");
});

test.each([
  [() => status(404), "changed"],
  [() => Response.json({ code: "local_proof" }, { status: 422 }), "disconnect_local_proof"],
  [() => status(403), "unconfirmed"],
  [() => Response.json({ ended_browsers: -1 }), "unconfirmed"],
  [
    () => {
      throw new TypeError("Lost response");
    },
    "unconfirmed",
  ],
] as const)("a refusal or ambiguous result does not announce success (%#)", async (response, expected) => {
  open(async () => response());
  await question();
  await click("Disconnect");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe(expected);
  expect(await screen.findByRole("listitem", { name: "Google" })).toBeTruthy();
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

test("a logout or replacement visit discards the old confirmation", async () => {
  const pending = Promise.withResolvers<Response>();
  const { replaceVisit } = open(() => pending.promise);
  await question();
  await click("Disconnect");
  replaceVisit();
  await setImmediate();
  expect(Boolean(screen.queryByRole("alertdialog"))).toBe(false);
  pending.resolve(Response.json({ ended_browsers: 0 }));
  await setImmediate();
  expect(screen.queryByRole("status")).toBeNull();
  expect(await screen.findByRole("listitem", { name: "Google" })).toBeTruthy();
});
