import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fakeApi, resetFakeApi } from "../../../../shared/web/__tests__/fake-api";
import { leaveSignedOut, leaveWithoutAsking } from "../../../../shared/web/src/unsaved";
import { trackAccess } from "../release-access";

const user = { role: "user", profile: "ada", version: 0, printer_ids: null } as const;
const prefix = "/api/hassio_ingress/opaque";
const settle = () => new Promise<void>((done) => setImmediate(done));
let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  delete document.documentElement.dataset["filamentHost"];
  delete document.documentElement.dataset["ingressPath"];
  resetFakeApi();
});

/** A verified visit, in this host, that left a design open. */
async function visit(ingress: string) {
  if (ingress) {
    document.documentElement.dataset["filamentHost"] = "home-assistant";
    document.documentElement.dataset["ingressPath"] = ingress;
  }
  window.history.replaceState(null, "", `${ingress}/help`);
  const permissions = `GET ${ingress}/api/session/permissions`;
  const api = fakeApi({ [permissions]: { body: user } });
  const runtime = new BrowserRuntime({ installed: [] });
  ({ dispose } = trackAccess(runtime, { show() {}, checking() {}, failed() {}, replaced() {} }));
  await settle();
  const design = {
    name: "Spool holder",
    address: "/designs/one",
    state: "working" as const,
    subscribe: () => () => {},
    close: mock(() => {}),
  };
  runtime.openWork.hold(design);
  async function answer(reply: { status: number } | { body: object }) {
    api.route(permissions, reply);
    window.dispatchEvent(new Event("focus"));
    await settle();
  }
  return { design, answer, held: () => runtime.openWork.sessions };
}

const hosts = [
  ["the workshop", ""],
  ["Home Assistant", prefix],
] as const;

test.each(hosts)("in %s, a short failure to verify access leaves open work running", async (_, ingress) => {
  const { design, answer, held } = await visit(ingress);
  await answer({ status: 503 });
  expect(held()).toEqual([design]);
  await answer({ body: user });
  expect(held()).toEqual([design]);
  expect(design.close).not.toHaveBeenCalled();
});

test.each(hosts.flatMap(([host, ingress]) => [401, 403].map((status) => [host, status, ingress] as const)))(
  "in %s, a %d ends open work",
  async (_, status, ingress) => {
    const { design, answer, held } = await visit(ingress);
    await answer({ status });
    expect(held()).toEqual([]);
    expect(design.close).toHaveBeenCalledTimes(1);
  },
);

test.each([
  { ...user, profile: "grace" },
  { role: "admin", profile: "ada", version: 1 },
])("a changed grant or profile ends open work before the page reloads: %o", async (access) => {
  const { design, answer, held } = await visit("");
  using reload = spyOn(location, "reload").mockImplementation(() => expect(design.close).toHaveBeenCalledTimes(1));
  await answer({ body: access });
  expect(reload).toHaveBeenCalledTimes(1);
  expect(held()).toEqual([]);
});

test("skipping the question about unsaved changes, as Back within an app does, leaves open work running", async () => {
  const { design, held } = await visit("");
  leaveWithoutAsking();
  expect(held()).toEqual([design]);
  expect(design.close).not.toHaveBeenCalled();
});

test("signing out, or closing the document, ends open work", async () => {
  const signedOut = await visit("");
  leaveSignedOut();
  expect(signedOut.held()).toEqual([]);
  expect(signedOut.design.close).toHaveBeenCalledTimes(1);
  dispose?.();

  const left = await visit("");
  window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: false }));
  expect(left.held()).toEqual([]);
  expect(left.design.close).toHaveBeenCalledTimes(1);
});
