import { afterEach, expect, test } from "bun:test";
import type { Result } from "@prism3d/cad-sdk";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { OtherEngine, slotted, types } from "../../build/__tests__/steps";
import { LocalWorker } from "../../open/__tests__/workers";
import { OpenDesign } from "../../open/open-design";
import { type OperationGrant, openOperationFor } from "../open-operation";
import { signedFixture } from "./fixture";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

const change = { type: "parameter.change", parameter: "p_slot", value: "20 mm" };

async function setup() {
  const runtime = new BrowserRuntime({ installed: [] });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: [] } });
  const workers: LocalWorker[] = [];
  const design = new OpenDesign("Bracket", slotted, {}, () => {
    const worker = new LocalWorker({ types, start: async () => new OtherEngine() });
    workers.push(worker);
    return worker;
  });
  runtime.openWork.hold(design);
  cleanup.push(() => {
    runtime.setSession(null);
    design.close();
  });
  const ready = () => waitFor(() => expect(design.shown.view?.number).toBe(design.shown.state.number));
  await ready();

  const operations = openOperationFor(design);
  const item = signedFixture();
  const data = new Blob([Uint8Array.from(item.source)]);
  const sources = [data];
  const complete: Result = {
    ok: true,
    outputs: [
      {
        id: "named-output",
        representation: "fixture.xyz-u8",
        space: "design",
        units: "mm",
        bytes: 3,
        sha256: "fixture",
        data,
      },
    ],
    provenance: { id: "fixture", recipeSha256: "fixture", recipe: item.recipe },
  };
  const authority = new AbortController();
  const purpose = new AbortController();
  const contexts: AbortSignal[] = [];
  const requests = (evaluate: () => Promise<Result> = async () => complete): OperationGrant => ({
    lifetime: authority.signal,
    bind(context) {
      contexts.push(context);
      return { evaluate, cancel: () => undefined };
    },
  });
  const start = (resolve: () => OperationGrant | undefined = requests, use = purpose.signal) =>
    operations.start(runtime, use, resolve, item.json, sources);
  return { workers, design, runtime, ready, operations, complete, authority, purpose, contexts, requests, start };
}

test("editing invalidates completed output before the worker answers, and retry uses the new revision", async () => {
  const { design, operations, start, contexts, ready } = await setup();
  expect(openOperationFor(design)).toBe(operations);
  expect(operations.state).toEqual({ status: "idle" });
  await start();
  expect(operations.state).toMatchObject({ status: "complete", number: 1 });
  const edited = design.run(change);
  expect(contexts[0]?.aborted).toBe(true);
  expect(operations.state).toEqual({ status: "refused", reason: "stale" });
  expect(await edited).toMatchObject({ ok: true });
  await ready();
  await start();
  expect(operations.state).toMatchObject({ status: "complete", number: 2 });
  expect(design.shown.view?.bodies).toEqual(["s_plate/1"]);
});

test("grant loss wins over a late result and cannot fall back to another resolution", async () => {
  const { operations, start, complete, authority, contexts, requests } = await setup();
  const late = Promise.withResolvers<Result>();
  let resolved = 0;
  const pending = start(() => {
    resolved += 1;
    return requests(() => late.promise);
  });
  expect(operations.state).toEqual({ status: "running" });
  authority.abort();
  expect(contexts[0]?.aborted).toBe(true);
  expect(operations.state).toEqual({ status: "refused", reason: "withdrawn" });
  late.resolve(complete);
  await pending;
  expect(operations.state).toEqual({ status: "refused", reason: "withdrawn" });
  expect(resolved).toBe(1);
});

test("cancel, a changed purpose and a stopped worker cannot reuse earlier work", async () => {
  const { operations, design, workers, start, purpose, complete, requests } = await setup();
  const late = Promise.withResolvers<Result>();
  const pending = start(() => requests(() => late.promise));
  operations.cancel();
  expect(operations.state).toEqual({ status: "refused", reason: "cancelled" });
  await start();
  purpose.abort();
  expect(operations.state).toEqual({ status: "refused", reason: "stale" });
  late.resolve(complete);
  await pending;
  await start(requests, new AbortController().signal);
  expect(operations.state).toMatchObject({ status: "complete", number: 1 });
  workers[0]?.break();
  expect(operations.state).toEqual({ status: "refused", reason: "stale" });
  expect(design.shown.stopped).toBe("fault");
});

test("an absent selection or failed operation cannot replace the current design", async () => {
  const { operations, design, start, requests } = await setup();
  await start(() => undefined);
  expect(operations.state).toEqual({ status: "refused", reason: "unavailable" });
  await start(() =>
    requests(async () => {
      throw new Error("fixture failure");
    }),
  );
  expect(operations.state).toEqual({ status: "refused", reason: "failed" });
  expect(design.shown.state.design).toEqual(slotted);
  await start();
  expect(operations.state).toMatchObject({ status: "complete" });
});

test("the release session must hold this design and losing the session hides even completed bytes", async () => {
  const { operations, start, runtime, design, requests } = await setup();
  await start();
  expect(operations.state).toMatchObject({ status: "complete" });
  runtime.setSession(null);
  expect(operations.state).toEqual({ status: "refused", reason: "withdrawn" });
  let resolved = false;
  await start(() => {
    resolved = true;
    return requests();
  });
  expect(resolved).toBe(false);
  runtime.openWork.end();
  expect(design.operationRevision()).toBeUndefined();
});
