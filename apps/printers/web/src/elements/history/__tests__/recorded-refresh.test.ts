import { expect, test } from "bun:test";
import { mock } from "node:test";
import { printerFixture } from "../../../fleet-data/__tests__/printer-fixture";
import { settle, status } from "./fixture";
import { bed, firstJob, nextJob } from "./print-fixture";
import { archive, first, recorded, run, second } from "./recorded-fixture";

function changed(id = "1") {
  return new MessageEvent("printer", { data: JSON.stringify(printerFixture({ id, print_readings: true })) });
}

test("a stalled binding check hides the job and verified readings before a refusal arrives", async () => {
  const pending = Promise.withResolvers<Response>();
  let checking = false;
  const view = recorded((url) => (checking && url.pathname.endsWith(firstJob) ? pending.promise : undefined));
  await view.choose(first);
  await view.choose("View archive");
  await view.waitForState("verified");
  await view.choose("Table");
  checking = true;
  view.stream().dispatchEvent(changed("2"));
  await settle();
  expect(view.state()).toBe("verified");
  view.stream().dispatchEvent(changed());
  await settle();
  expect(view.state()).toBe("loading");
  expect(view.screen.queryByRole("region", { name: "Recorded print" })).toBeNull();
  expect(view.screen.queryByRole("table")).toBeNull();
  expect(view.screen.queryByRole("definition")).toBeNull();
  pending.resolve(status(404));
  await view.waitForState("changed");
  expect(view.doc.activeElement === view.screen.getByRole("alert")).toBe(true);
});

test("rechecking the source cancels an in-flight archive and ignores its late answer", async () => {
  const pending = Promise.withResolvers<Response>();
  const old = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<RequestInit>();
  let checking = false;
  const view = recorded((url, init) => {
    if (checking && url.pathname.endsWith(firstJob)) return pending.promise;
    if (url.pathname.endsWith("/archive")) {
      started.resolve(init);
      return old.promise;
    }
    return undefined;
  });
  await view.choose(first);
  await view.choose("View archive");
  const { signal } = await started.promise;
  checking = true;
  view.stream().dispatchEvent(changed());
  await settle();
  expect(signal?.aborted).toBe(true);
  old.resolve(Response.json(archive()));
  await settle();
  expect(view.screen.queryByRole("table")).toBeNull();
  pending.resolve(status(403));
  await view.waitForState("denied");
});

test.each(["Chart", "Back", "Print history", "Bed samples"])(
  "the verified table restores focus to %s after revalidation",
  async (name) => {
    const pending = Promise.withResolvers<Response>();
    let checking = false;
    const view = recorded((url) => {
      if (!checking) return undefined;
      if (url.pathname.endsWith(firstJob)) return pending.promise;
      // A card notice should not redownload a completed recording.
      if (url.pathname.endsWith("/archive")) return status(503);
      return undefined;
    });
    await view.choose(first);
    await view.choose("View archive");
    await view.waitForState("verified");
    await view.choose("Table");
    const control = () =>
      name === "Bed samples" ? view.screen.getByRole<HTMLElement>("region", { name }) : view.button(name);
    control().focus();
    checking = true;
    view.stream().dispatchEvent(changed());
    await settle();
    expect(view.state()).toBe("loading");
    pending.resolve(Response.json({ ...run(), channels: [bed] }));
    await view.waitForState("verified");
    expect(view.screen.queryByRole("img")).toBeNull();
    expect(view.doc.activeElement === control()).toBe(true);
  },
);

test("a channel in a retained graph keeps focus across a successful binding check", async () => {
  const pending = Promise.withResolvers<Response>();
  let checking = false;
  const view = recorded((url) => (checking && url.pathname.endsWith(firstJob) ? pending.promise : undefined));
  await view.choose(first);
  await view.waitForState("retained");
  view.button("Bed").focus();
  checking = true;
  view.stream().dispatchEvent(changed());
  await settle();
  expect(view.state()).toBe("loading");
  expect(view.screen.queryByRole("img")).toBeNull();
  pending.resolve(Response.json({ ...run(), channels: [bed] }));
  await view.waitForState("retained");
  expect(view.doc.activeElement === view.button("Bed")).toBe(true);
});

test("printer notices add newly qualified runs and refresh outcomes without reopening history", async () => {
  const active = { ...run(), ended_at: null, outcome: null };
  let prints: (typeof active | ReturnType<typeof run>)[] = [];
  const view = recorded((url) =>
    url.pathname.endsWith("/prints") ? Response.json({ prints, next: null }) : undefined,
  );
  await view.waitForState("empty");
  prints = [active];
  view.stream().dispatchEvent(changed());
  await settle();
  expect(view.state()).toBe("list");
  expect(view.button(first).dataset["outcome"]).toBe("active");
  view.button(first).focus();
  prints = [run(nextJob), run()];
  view.stream().dispatchEvent(changed());
  await settle();
  expect(view.button(first).dataset["outcome"]).toBe("failed");
  expect(view.button(second).dataset["outcome"]).toBe("interrupted");
  expect(view.doc.activeElement === view.button(first)).toBe(true);
});

test.each(["list", "archive"])("connected %s rechecks quiet access even without a session change", async (source) => {
  mock.timers.enable({ apis: ["setInterval"] });
  let denied = false;
  const view = recorded((url) =>
    denied && (url.pathname.endsWith("/prints") || url.pathname.endsWith(firstJob)) ? status(403) : undefined,
  );
  try {
    await view.waitForState("list");
    if (source === "archive") {
      await view.choose(first);
      await view.choose("View archive");
      await view.waitForState("verified");
    }
    view.stream().dispatchEvent(new Event("open"));
    await settle();
    expect(view.state()).toBe(source === "archive" ? "verified" : "list");
    denied = true;
    mock.timers.tick(30_000);
    await settle();
    expect(view.state()).toBe("denied");
    expect(view.screen.queryByRole("list")).toBeNull();
    expect(view.screen.queryByRole("table")).toBeNull();
  } finally {
    view.panel.remove();
    mock.timers.reset();
  }
});

test("a permission refresh clears refused history without waiting for the next timer", async () => {
  let denied = false;
  const view = recorded(() => (denied ? status(401) : undefined));
  await view.waitForState("list");
  denied = true;
  view.doc.defaultView?.dispatchEvent(new Event("prism3d:refresh-access"));
  await view.waitForState("denied");
  expect(view.screen.queryByRole("list")).toBeNull();
  expect(view.doc.activeElement === view.screen.getByRole("alert")).toBe(true);
});

test("a disconnected list still finds later runs on the same page", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let empty = true;
  const view = recorded(() => (empty ? Response.json({ prints: [], next: null }) : undefined));
  try {
    await view.waitForState("empty");
    empty = false;
    mock.timers.tick(5_000);
    await settle();
    expect(view.state()).toBe("list");
  } finally {
    view.panel.remove();
    mock.timers.reset();
  }
});
