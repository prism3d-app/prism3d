import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { type EngineChoices, watchBrowserEngines } from "../../../availability/preferences";
import { restoreRegistry } from "../../../local/__tests__/bun-registry";
import { targetModel } from "../../../physical-target/selection";
import { SlicerPage } from "../page";
import { engineHost } from "./browser-engine-host";

if (!customElements.get("slicer-page")) customElements.define("slicer-page", SlicerPage);
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
  restoreRegistry();
});

type Host = Awaited<ReturnType<typeof engineHost>>;
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const click = (name: string | RegExp) => fireEvent.click(button(name));
const local = "Slice on this device";
const retry = "Retry on this device";
const error = (reason: string) =>
  waitFor(() =>
    expect(document.querySelector(".slicer-page-browser-progress [data-error]")?.getAttribute("data-error")).toBe(
      reason,
    ),
  );

async function mount(enabled?: string[]) {
  const host = await engineHost(enabled);
  cleanup.push(host.close);
  document.body.append(host.page);
  await screen.findByRole("button", { name: "Engine: Choose browser engine" });
  return host;
}

async function pin(host: Host, id: "one" | "two" = "one") {
  click(/^Engine:/);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: new RegExp(`^Echo ${id}`) }));
  click("Use printer profile");
  await waitFor(() => expect(host.model.plans.read("plate1")?.selection).toEqual(host[id].row.selection));
  expect(button(local).disabled).toBe(false);
}

async function activate(plate: string) {
  fireEvent.change(screen.getByRole("combobox", { name: "Active plate" }), { target: { value: plate } });
  await waitFor(() =>
    expect(screen.getByRole<HTMLSelectElement>("combobox", { name: "Active plate" }).value).toBe(plate),
  );
}

test("only explicit use starts a signed worker and the result stays bound to the selected build and plate", async () => {
  const host = await mount();
  const { jobs, model, reads, profiles, workers, grants, two } = host;
  click(/^Engine:/);
  click("Cancel");
  expect([grants, reads, profiles, workers]).toEqual([[], [], [], []]);
  await pin(host, "two");
  expect(profiles).toEqual(["two"]);
  expect([reads, workers]).toEqual([[], []]);
  const stamp = model.editStamp;
  click("Plates & parts");
  await host.page.updateComplete;
  const progress: number[] = [];
  const stop = jobs.subscribe(() => {
    const state = jobs.state("plate1");
    if (state.status === "running" && state.percent !== null) progress.push(state.percent);
  });
  click(local);
  await waitFor(() => expect(jobs.state("plate1").status).toBe("complete"));
  stop();
  expect(progress).toEqual([50]);
  expect(profiles).toEqual(["two", "two", "two"]);
  expect(workers).toEqual(["two"]);
  expect(reads).toEqual([`/fixture/${two.item.pin.sha256}.bin`]);
  expect(new Set(grants)).toEqual(new Set(["two"]));
  const result = jobs.completed("plate1");
  expect(result?.result.recipe.selection).toEqual(two.row.profile?.native);
  expect(model.editStamp).toBe(stamp);
  expect(jobs.state("plate2")).toEqual({ status: "idle" });
  expect(screen.getAllByText("Sliced on this device").length).toBeGreaterThan(0);
  await activate("plate2");
  expect(screen.queryByRole("button", { name: local })).toBeNull();
  await activate("plate1");
  expect(jobs.completed("plate1")).toBe(result);
  host.lifetime.abort();
  await host.page.updateComplete;
  expect(jobs.completed("plate1")).toBeUndefined();
  expect(screen.queryByText("Sliced on this device")).toBeNull();
});

test("a changed engine retains only stale provenance until this plate is sliced again", async () => {
  const host = await mount();
  await pin(host);
  click(local);
  await waitFor(() => expect(host.jobs.state("plate1").status).toBe("complete"));
  const previous = host.jobs.completed("plate1")?.result.recipe.selection;
  await pin(host, "two");
  await waitFor(() => expect(host.page.querySelector('[data-result="stale"]')?.getAttribute("role")).toBe("status"));
  expect(host.jobs.completed("plate1")).toBeUndefined();
  expect(host.jobs.previous("plate1")).toEqual(previous);
  expect(host.jobs.previous("plate2")).toBeUndefined();
  click(/^Engine:/);
  click("Review effective settings");
  const result = await screen.findByRole("dialog", { name: "Review effective settings" });
  await within(result).findByText(/Out of date · one/);
  click("Close");
  click("Plates & parts");
  await host.page.updateComplete;
  expect(screen.getByText("Out of date", { exact: true }).isConnected).toBe(true);
  click(local);
  await waitFor(() => expect(host.jobs.state("plate1").status).toBe("complete"));
  expect(host.jobs.previous("plate1")).toBeUndefined();
  expect(host.jobs.completed("plate1")?.result.recipe.selection.distribution.id).toBe("two");
});

test("cancel during profile loading even from another plate; no late worker, explicit retry only", async () => {
  const host = await mount();
  await pin(host);
  const gate = Promise.withResolvers<void>();
  host.controls.gate = gate.promise;
  const stamp = host.model.editStamp;
  click(local);
  await waitFor(() => expect(host.profiles.length).toBe(2));
  expect(screen.getByText("Loading browser engine…").isConnected).toBe(true);
  click("Plates & parts");
  await host.page.updateComplete;
  expect(screen.getByText("Loading engine").isConnected).toBe(true);
  await activate("plate2");
  click("Cancel");
  gate.resolve();
  await activate("plate1");
  await error("cancelled");
  expect(screen.getByText("Canceled").isConnected).toBe(true);
  expect(host.model.editStamp).toBe(stamp);
  expect(host.workers).toEqual([]);
  click(retry);
  await waitFor(() => expect(host.jobs.state("plate1").status).toBe("complete"));
  expect(host.workers).toEqual(["one"]);
});

test("reviewing one engine does not load another plate’s saved engine on navigation", async () => {
  const host = await mount();
  host.model.plans.select("plate1", host.one.row.selection);
  host.model.plans.select("plate2", host.two.row.selection);
  await host.page.updateComplete;
  click("Review print settings");
  await screen.findByRole("button", { name: "Wall loops" });
  await activate("plate2");
  await host.page.updateComplete;
  expect(host.grants).toEqual(["one"]);
  expect(host.profiles).toEqual(["one"]);
  expect(button("Review print settings").disabled).toBe(false);
  click(local);
  await waitFor(() => expect(host.jobs.state("plate2").status).toBe("complete"));
  expect(host.workers).toEqual(["two"]);
  expect(host.reads).toEqual([`/fixture/${host.two.item.pin.sha256}.bin`]);
});

test("withdrawal while validating plate 2 leaves plate 1’s result and both selections intact", async () => {
  const host = await mount();
  await pin(host);
  click(local);
  await waitFor(() => expect(host.jobs.state("plate1").status).toBe("complete"));
  const sibling = host.jobs.completed("plate1");
  await activate("plate2");
  click(/^Engine:/);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^Echo two/ }));
  click("Use printer profile");
  await waitFor(() => expect(button(local).disabled).toBe(false));
  const stamp = host.model.editStamp;
  const gate = Promise.withResolvers<void>();
  host.controls.gate = gate.promise;
  const count = host.profiles.length;
  click(local);
  await waitFor(() => expect(host.profiles.length).toBeGreaterThan(count));
  host.distributions.delete("two");
  gate.resolve();
  await error("missing");
  expect(host.workers).toEqual(["one"]);
  expect(host.jobs.completed("plate1")).toBe(sibling);
  expect(host.jobs.completed("plate2")).toBeUndefined();
  expect(host.model.editStamp).toBe(stamp);
  expect(host.model.plans.read("plate2")?.selection).toEqual(host.two.row.selection);
});

test("offline profile and unavailable package failures never substitute a build or upload", async () => {
  const host = await mount();
  await pin(host);
  const stamp = host.model.editStamp;
  host.controls.offline = true;
  click(local);
  await error("unavailable");
  expect(host.workers).toEqual([]);
  host.controls.offline = false;
  host.controls.missing = true;
  click(retry);
  await error("engine");
  expect(host.reads).toEqual([]);
  expect(host.model.editStamp).toBe(stamp);
  host.controls.missing = false;
  click(retry);
  await waitFor(() => expect(host.jobs.state("plate1").status).toBe("complete"));
  expect(host.reads).toHaveLength(1);
});

test("denied access or a mismatched grant after listing cannot read a different package", async () => {
  const host = await mount();
  await pin(host);
  host.controls.allowed = false;
  click(local);
  await error("unavailable");
  host.controls.allowed = true;
  host.controls.substitute = true;
  click(retry);
  await error("selection");
  expect(host.profiles).toEqual(["one"]);
  expect(host.reads).toEqual([]);
  expect(host.model.plans.read("plate1")?.selection).toEqual(host.one.row.selection);
});

test("the last visible action rechecks live policy, target and metadata before requesting a grant", async () => {
  const host = await mount();
  await pin(host);
  const { page, model, grants, controls, distributions } = host;
  const count = grants.length;
  const before = distributions.get("one");
  if (!before) throw new Error("Missing fixture");
  distributions.set("one", { ...before, allowed: false });
  click(local);
  await page.updateComplete;
  expect(button(local).disabled).toBe(true);
  expect(page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("policy");
  distributions.set("one", before);
  controls.unavailable = true;
  page.requestUpdate();
  await page.updateComplete;
  expect(button(local).disabled).toBe(true);
  controls.unavailable = false;
  click("Retry profiles");
  await waitFor(() => expect(button(local).disabled).toBe(false));
  const nozzle = targetModel("bambu-a1")?.nozzles.find((item) => item.diameterMicrons === 600);
  if (!nozzle) throw new Error("Missing test nozzle");
  const old = button(local);
  model.setPhysicalTarget({ modelId: "bambu-a1", nozzleId: nozzle.id, surfaceId: null });
  fireEvent.click(old);
  await page.updateComplete;
  expect(button(local).disabled).toBe(true);
  expect(grants).toHaveLength(count);
  expect(host.profiles).toEqual(["one"]);
  expect(host.workers).toEqual([]);
});

for (const change of ["account", "permissions"]) {
  test(`${change} change retires the old model's access even if the selection is still enabled`, async () => {
    const host = await mount();
    await pin(host);
    const old = button(local);
    if (change === "account") host.controls.owner = "cd123456-1234-4567-8901-123456789abc";
    host.session(2);
    fireEvent.click(old);
    await screen.findByText(/Your access changed/);
    expect(button(local).disabled).toBe(true);
    expect(host.profiles).toEqual(["one"]);
    expect(host.reads).toEqual([]);
  });
}

test("no enabled engines links to Settings; live toggles preserve the saved pin and never load assets", async () => {
  const host = await mount([]);
  expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("none-enabled");
  expect(screen.getByRole("link", { name: "Settings → Slicer" }).getAttribute("href")).toBe(
    "/settings?category=slicer",
  );
  let current: EngineChoices | undefined;
  const watch = watchBrowserEngines(host.runtime, (choices) => {
    current = choices;
  });
  cleanup.unshift(watch.unsubscribe);
  async function toggle(enabled: boolean) {
    await waitFor(() => expect(current?.status).toBe("ready"));
    if (current?.status !== "ready") throw new Error("Missing choices");
    expect(await current.setEnabled("two", enabled)).toBe("saved");
  }
  await toggle(true);
  await screen.findByRole("button", { name: /^Engine:/ });
  expect(host.page.querySelector("[data-profile-error]")?.getAttribute("data-profile-error")).toBe("disabled");
  expect(host.profiles).toEqual([]);
  await pin(host, "two");
  click("Review print settings");
  await screen.findByRole("button", { name: "Wall loops" });
  const reads = host.profiles.length;
  await toggle(false);
  await waitFor(() => expect(button(local).disabled).toBe(true));
  await toggle(true);
  await waitFor(() => expect(button(local).disabled).toBe(false));
  expect(host.model.plans.read("plate1")?.selection).toEqual(host.two.row.selection);
  expect(host.profiles).toHaveLength(reads);
  expect(host.workers).toEqual([]);
});
