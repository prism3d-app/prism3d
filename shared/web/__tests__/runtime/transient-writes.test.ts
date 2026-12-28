import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/query-core";
import type { Mutation, RequestContext } from "../../src/runtime";
import { write } from "../../src/runtime/writes";
import { bob, inventory } from "./fixture";

const transient: Mutation<string, string> = {
  owner: inventory,
  transient: true,
  record: () => ["notes"],
  async write(text, { request }) {
    return (await request("notes", { method: "POST", body: text })).text();
  },
};

async function settleWithoutKeepingData(client: QueryClient, assertOutcome: () => Promise<unknown>) {
  const cache = client.getMutationCache();
  const removed = Promise.withResolvers<void>();
  const unsubscribe = cache.subscribe((event) => {
    if (event.type === "removed") removed.resolve();
  });
  try {
    await assertOutcome();
    await removed.promise;
    expect(cache.getAll()).toEqual([]);
  } finally {
    unsubscribe();
  }
}

function send(client: QueryClient, request: RequestContext["request"], signal = new AbortController().signal) {
  return write(client, transient, "Private draft", { session: bob, signal, request });
}

async function confirm(client: QueryClient) {
  await settleWithoutKeepingData(client, async () => {
    const result = send(client, async () => new Response("Private note"));
    await expect(result).resolves.toBe("Private note");
  });
}

test("a confirmed transient write releases its draft and result", async () => {
  const client = new QueryClient();
  await confirm(client);
});

test("a failed transient write releases its draft and a later write can succeed", async () => {
  const client = new QueryClient();
  const failure = new Error("Fixture refusal");
  await settleWithoutKeepingData(client, async () => {
    const result = send(client, async () => {
      throw failure;
    });
    await expect(result).rejects.toBe(failure);
  });
  await confirm(client);
});

test("an aborted transient write releases its draft and does not block a later write", async () => {
  const client = new QueryClient();
  const scope = new AbortController();
  const dispatched = Promise.withResolvers<void>();
  await settleWithoutKeepingData(client, async () => {
    const result = send(
      client,
      async () => {
        dispatched.resolve();
        return new Promise<Response>((_resolve, reject) => {
          scope.signal.addEventListener("abort", () => reject(scope.signal.reason), { once: true });
        });
      },
      scope.signal,
    );
    const observed = result.catch((error: unknown) => error);
    await dispatched.promise;
    scope.abort();
    expect(await observed).toHaveProperty("code", "session-changed");
  });
  await confirm(client);
});
