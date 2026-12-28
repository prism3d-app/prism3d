import { expect, test } from "bun:test";
import { BrowserRuntime, ResourceController } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { LitElement } from "lit";
import { SignedOut } from "../errors";
import { isGone, readOnce, readValue, resource, unread } from "../query";

type Answer = ReturnType<typeof Promise.withResolvers<string>>;

function replies() {
  const pending: Answer[] = [];
  const runtime = new BrowserRuntime({ installed: [{ id: "filament", apiBase: "/api/filament/" }] });
  runtime.setSession({ epoch: 0, access: { role: "user", profile: "reader", version: 1, printer_ids: [] } });
  const answer = resource(["shelf"], () => {
    const next = Promise.withResolvers<string>();
    pending.push(next);
    return next.promise;
  });
  return { runtime, answer, pending };
}

class Shelf extends LitElement {
  readonly data = new ResourceController<string>(this);

  protected override createRenderRoot() {
    return this;
  }

  get shown() {
    return readValue(this.data.value);
  }
}
customElements.define("filament-query-fixture", Shelf);

function place({ runtime, answer }: ReturnType<typeof replies>) {
  const shelf = new Shelf();
  shelf.data.use(runtime, answer);
  document.body.append(shelf);
  return shelf;
}

test("a stale read keeps the last answer visible and clearly marks it when the refresh fails", async () => {
  const fixture = replies();
  const first = place(fixture);
  await waitFor(() => expect(fixture.pending).toHaveLength(1));
  fixture.pending[0]?.resolve("your spools");
  await waitFor(() => expect(first.shown.value).toBe("your spools"));
  first.remove();
  const again = place(fixture);
  await waitFor(() => expect(fixture.pending).toHaveLength(2));
  expect(again.shown.value).toBe("your spools");
  fixture.pending[1]?.reject(new Error("500"));
  await waitFor(() => expect(again.shown).toEqual({ value: "your spools", error: unread }));
});

test("a signed-out read does not show a second error while the host handles access", async () => {
  const fixture = replies();
  const shelf = place(fixture);
  await waitFor(() => expect(fixture.pending).toHaveLength(1));
  fixture.pending[0]?.reject(new SignedOut());
  await waitFor(() => expect(shelf.data.value?.status).toBe("failed"));
  expect(shelf.shown).toEqual({ value: null, error: null });
});

test("a canceled short-lived read cannot revive an earlier form", async () => {
  const { runtime, answer, pending } = replies();
  const signal = new AbortController();
  const previous = readOnce(answer, signal.signal, runtime).catch((error: unknown) => error);
  await waitFor(() => expect(pending).toHaveLength(1));
  signal.abort();
  expect(await previous).toHaveProperty("name", "AbortError");
  const current = readOnce(answer, undefined, runtime);
  await waitFor(() => expect(pending).toHaveLength(2));
  pending[0]?.resolve("Store A");
  pending[1]?.resolve("Store B");
  expect(await current).toBe("Store B");
});

test.each([
  ["no record", { status: "ready", data: null, refreshing: false }, true],
  ["no catalog record", { status: "ready", data: "missing" }, true],
  ["a saved answer while it is read again", { status: "ready", data: null, refreshing: true }, false],
  ["a saved answer that could not be read again", { status: "failed", error: new Error("offline"), data: null }, false],
  ["a record", { status: "ready", data: {} }, false],
  ["nothing yet", undefined, false],
] as const)("%s is gone only once the server has just said so", (_, state, gone) => {
  expect(isGone(state)).toBe(gone);
});
