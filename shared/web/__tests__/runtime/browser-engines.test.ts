import { expect, test } from "bun:test";
import { BrowserRuntime, type Session } from "../../src/runtime";
import { alice, bob } from "./fixture";

const installed = [{ id: "slicer", apiBase: "/api/slicer/" }];

test("only an installed Slicer with verified access can read the host's current engine summaries", () => {
  const reads: Session[] = [];
  const engines = new Map([["stock", { name: "Example", allowed: true, builds: [] }]]);
  const browserEngines = (session: Session) => {
    reads.push(session);
    return session.access.profile === alice.access.profile ? engines : undefined;
  };
  const other = new BrowserRuntime({ installed: [], browserEngines });
  other.setSession(alice);
  expect(other.browserEngines).toBeUndefined();
  const runtime = new BrowserRuntime({ installed, browserEngines });
  expect(runtime.browserEngines).toBeUndefined();
  expect(reads).toEqual([]);
  runtime.setSession(alice);
  expect(runtime.browserEngines?.get("stock")?.allowed).toBe(true);
  engines.set("stock", { name: "Example", allowed: false, builds: [] });
  expect(runtime.browserEngines?.get("stock")?.allowed).toBe(false);
  runtime.setSession(bob);
  expect(runtime.browserEngines).toBeUndefined();
  runtime.setSession(null);
  expect(runtime.browserEngines).toBeUndefined();
  expect(reads).toEqual([alice, alice, bob]);
});

test("a release without browser packages is different from a failed metadata read", () => {
  const runtime = new BrowserRuntime({ installed });
  runtime.setSession(alice);
  expect(runtime.browserEngines?.size).toBe(0);
});
