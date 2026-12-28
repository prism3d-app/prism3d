import { expect, test } from "bun:test";
import { LitElement, render } from "lit";
import type { SavedRevision } from "../src/library";
import { RevisionHandoff } from "../src/revision-handoff";
import { BrowserRuntime, type Session } from "../src/runtime";

class EditorHost extends LitElement {}
customElements.define("revision-handoff-test-editor", EditorHost);

const session = { epoch: 1, access: { profile: "ada", role: "user", version: 1, printer_ids: null } } as const;
const saved: SavedRevision = {
  projectId: "p1",
  projectTitle: "Workshop model",
  fileId: "f1",
  revisionId: "r1",
  fileName: "Bracket.cad",
  revision: 1,
};
const address = "/workspace/cad?project=p1&file=f1&revision=r1";

function setup(place: () => Promise<HTMLElement>, href = address) {
  history.replaceState(null, "", href);
  const host = new EditorHost();
  document.body.append(host);
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: place,
  });
  runtime.setSession(session);
  const flow = new RevisionHandoff(host, "cad");
  const opened: SavedRevision[] = [];
  const receive = async (revision: SavedRevision) => {
    opened.push(revision);
  };
  let pending: Promise<void> | undefined;
  const show = () =>
    render(
      flow.render(() => {
        pending = flow.start(runtime, receive);
      }),
      host,
    );
  const chosen = (element: HTMLElement, detail: SavedRevision) =>
    element.dispatchEvent(new CustomEvent("projects-file-chosen", { bubbles: true, detail }));
  return { flow, runtime, host, opened, receive, show, chosen, retried: () => pending };
}

test("accepts one exact answer from the Projects publication", async () => {
  const element = document.createElement("div");
  const { flow, runtime, opened, receive, show, chosen } = setup(async () => element);
  await flow.start(runtime, receive);
  show();
  expect(element.isConnected).toBe(true);
  expect(element).toHaveProperty("selection", { projectId: "p1", fileId: "f1", revisionId: "r1" });
  chosen(element, { ...saved, revisionId: "newer" });
  expect(opened).toEqual([]);
  chosen(element, saved);
  chosen(element, saved);
  expect(opened).toEqual([saved]);
  expect(flow.waiting).toBe(false);
});

test.each(["detach", "profile"] as const)("ignores an answer after %s changes the visit", async (change) => {
  const element = document.createElement("div");
  const { flow, runtime, host, opened, receive, show, chosen } = setup(async () => element);
  await flow.start(runtime, receive);
  show();
  if (change === "detach") host.remove();
  else {
    const next: Session = { ...session, epoch: 2, access: { ...session.access, profile: "lee" } };
    runtime.setSession(next);
  }
  chosen(element, saved);
  expect(opened).toEqual([]);
});

test("stopping an unfinished open aborts it and makes the same selection available again", async () => {
  const element = document.createElement("div");
  const { flow, runtime, show, chosen } = setup(async () => element);
  const started = Promise.withResolvers<AbortSignal>();
  const completed = Promise.withResolvers<void>();
  const open = (_: SavedRevision, signal: AbortSignal) => {
    started.resolve(signal);
    return completed.promise;
  };
  await flow.start(runtime, open);
  show();
  chosen(element, saved);
  const signal = await started.promise;
  flow.stop();
  expect(signal.aborted).toBe(true);
  expect(flow.waiting).toBe(true);
  completed.resolve();
  await completed.promise;
  expect(flow.waiting).toBe(true);
});

test("an already-open different file is not closed or replaced by an address", async () => {
  let placed = 0;
  const { flow, runtime, receive } = setup(async () => {
    placed++;
    return document.createElement("div");
  });
  await flow.start(runtime, receive, { saved: { ...saved, revisionId: "r2" } });
  expect(flow.waiting).toBe(true);
  const host = document.createElement("div");
  let closed = false;
  render(
    flow.occupied("a design", () => {
      closed = true;
    }),
    host,
  );
  host.querySelector("button")?.click();
  expect(closed).toBe(true);
  await flow.start(runtime, receive, { saved });
  expect(flow.waiting).toBe(false);
  expect(placed).toBe(0);
});

test("retries a failed placement, without dropping the exact selection", async () => {
  const element = document.createElement("div");
  let calls = 0;
  const { flow, runtime, receive, host, show, chosen, opened, retried } = setup(async () => {
    if (++calls === 1) throw new Error("Unavailable");
    return element;
  });
  show();
  expect(host.querySelector('[role="status"]')).not.toBeNull();
  await flow.start(runtime, receive);
  show();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/workspace/library/projects/p1#revision-r1");
  host.querySelector<HTMLButtonElement>('button[data-action="secondary"]')?.click();
  await retried();
  show();
  chosen(element, saved);
  expect(opened).toEqual([saved]);
});

test("an incomplete handoff shows an error and does not load Projects", async () => {
  let placed = false;
  const { flow, runtime, receive, host, show } = setup(async () => {
    placed = true;
    return document.createElement("div");
  }, "/workspace/cad?project=p1");
  await flow.start(runtime, receive);
  show();
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector("a")?.getAttribute("href")).toBe("/workspace/library");
  expect(placed).toBe(false);
});
