import { expect, type Page, test } from "@playwright/test";
import { button, fits } from "./capture";
import { openSettings, retentionOptions } from "./fixture";

// Same idle meter and policy transitions as the disposable capture_settings service test.
// Script the owner's answers, not a second implementation of inheritance in the browser.
function id(n: number) {
  return `00000000-0000-0000-0000-${n.toString(16).padStart(12, "0")}`;
}

const device = { source: id(3), generation: id(4), device: id(5) };
const deviceName = `Device ${device.device} · Source ${device.source} · Generation ${device.generation}`;
const series = { device, capability: "power", channel: id(6) };
const binding = { resource: { place: id(9) }, revision: id(10), from: "1970-01-01T00:00:00Z", until: null };
const bindings = [{ ...binding, resource: { machine: id(7) }, revision: id(8) }, binding];
const history = { phase: "idle", purpose: "history" };
const detector = { phase: "idle", purpose: "detector" };
const dryers = { id: id(12), name: "Dryers", schedule: [{ ...history, sampling: "on_change" }] };
const diagnostics = { id: id(13), name: "Diagnostics", schedule: [{ ...history, sampling: "full" }] };
const initial = {
  revision: "original",
  workshop: [{ ...detector, sampling: "full" }],
  profiles: [diagnostics, dryers],
  assignments: [{ device, profile: dryers.id }],
  devices: [],
  series: [],
  retention: [],
};
const graphOff = { ...initial, series: [{ series, schedule: [{ ...history, sampling: "off" }] }] };
const savedOff = { ...graphOff, revision: "off" };
const reassigned = { ...savedOff, assignments: [{ device, profile: diagnostics.id }] };
const savedAssignment = { ...reassigned, revision: "reassigned" };
const reset = { ...savedAssignment, series: [{ series, schedule: [] }] };
const savedReset = { ...reset, revision: "inherited" };
const proposals = [graphOff, reassigned, reset];
const fromDryers = { origin: { profile: dryers.id }, sampling: "on_change" };
const explicit = { origin: "series", sampling: "off" };
const inherited = { origin: { profile: diagnostics.id }, sampling: "full" };

type Graph = typeof fromDryers | typeof explicit;

function view(edit: (typeof proposals)[number] | typeof initial, graph: Graph) {
  return {
    edit,
    retention_options: retentionOptions,
    phases: ["idle"],
    purposes: ["history", "detector"],
    presets: [],
    channels: [
      {
        series,
        bindings,
        phase: "idle",
        effective: [
          { ...history, ...graph },
          { ...detector, origin: "workshop", sampling: "full" },
        ],
        rules: [{ binding, rule: id(11), required: "every_reading", eligibility: "sufficient", interrupted: true }],
      },
    ],
  };
}

const snapshots = [
  view(initial, fromDryers),
  view(savedOff, explicit),
  view(savedAssignment, explicit),
  view(savedReset, inherited),
];

function historyReview(before: Graph, after: Graph) {
  return { impacts: [{ series, bindings, changes: [{ ...history, before, after, rules: [] }] }], preserved: [] };
}

const reviews = [
  historyReview(fromDryers, explicit),
  { impacts: [], preserved: [{ series, ...history, ...explicit }] },
  historyReview(explicit, inherited),
];

async function workshop(page: Page) {
  const writes: unknown[] = [];
  let step = 0;
  await page.route("**/api/settings/capture", async (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: snapshots[step] });
    writes.push([request.method(), request.postDataJSON()]);
    step++;
    return route.fulfill({ json: { revision: snapshots[step]?.edit.revision } });
  });
  await page.route("**/api/settings/capture/preview", async (route) => {
    const request = route.request();
    writes.push([request.method(), request.postDataJSON()]);
    return route.fulfill({ json: { revision: proposals[step]?.revision, ...reviews[step] } });
  });
  const unexpected = await openSettings(page, "admin", "capture");
  await page.getByRole("link", { name: "Capture" }).press("Enter");
  return { writes, unexpected };
}

async function assign(page: Page) {
  const launch = button(page, "Assign Diagnostics");
  await launch.press("Enter");
  await page.getByRole("checkbox", { name: deviceName }).press("Space");
  await button(page, "Review 1 device").press("Enter");
  const kept = page.getByRole("group", { name: "Preserved overrides" });
  await expect(kept.locator("dd")).toHaveAttribute("data-origin", "series");
  await expect(kept.locator("dd")).toHaveAttribute("data-sampling", "off");
  await expect(page.locator("[data-preserved]")).toHaveAttribute("data-devices", "0");
  await fits(page);
  await button(page, "Apply together").press("Enter");
  await expect(page.getByRole("status")).toHaveAttribute("data-updated", "1");
  await button(page, "Done").press("Enter");
  await expect(launch).toBeFocused();
}

for (const width of [1280, 390]) {
  test(`Reassigning a meter keeps graph Off until reset, without disabling ordered input at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    const { writes, unexpected } = await workshop(page);
    const meter = button(page, deviceName);
    const graph = button(page, "Graph history");
    const ordered = button(page, "Ordered automation input");
    const review = button(page, "Review changes");
    const reading = page.getByRole("group", { name: `power · Channel ${series.channel}` });
    await meter.press("Enter");
    await expect(graph).toHaveAttribute("data-profile", dryers.id);
    await expect(graph).toHaveAttribute("data-sampling", "on_change");
    await graph.press("Enter");
    await button(page, "Off").press("Space");
    await review.press("Enter");
    await expect(reading).toHaveAttribute("data-sampling", "off");
    await expect(page.getByRole("alert")).toHaveCount(0);
    expect(writes).toEqual([["POST", graphOff]]);
    await button(page, "Turn off").press("Enter");
    await expect(page.getByRole("heading", { name: "Capture profiles" })).toBeFocused();
    await meter.press("Enter");
    await expect(graph).toHaveAttribute("data-origin", "series");
    await expect(graph).toHaveAttribute("data-sampling", "off");
    await expect(ordered).toHaveAttribute("data-sampling", "full");
    await page.keyboard.press("Escape");
    await expect(meter).toBeFocused();
    await assign(page);
    await expect(button(page, "Unassign Diagnostics")).toBeVisible();
    await meter.press("Enter");
    await expect(graph).toHaveAttribute("data-origin", "series");
    await expect(graph).toHaveAttribute("data-sampling", "off");
    await graph.press("Enter");
    await button(page, "Inherit").press("Space");
    await review.press("Enter");
    await expect(reading).toHaveAttribute("data-profile", diagnostics.id);
    await expect(reading).toHaveAttribute("data-sampling", "full");
    await button(page, "Reset to inherit").press("Enter");
    await expect(page.locator('[data-state="saved"]')).toBeVisible();
    await page.goto("/settings?capture&category=capture");
    await meter.press("Enter");
    await expect(graph).toHaveAttribute("data-profile", diagnostics.id);
    await expect(graph).toHaveAttribute("data-sampling", "full");
    await expect(ordered).toHaveAttribute("data-origin", "workshop");
    await expect(ordered).toHaveAttribute("data-sampling", "full");
    await fits(page);
    expect(writes).toEqual(
      proposals.flatMap((edit) => [
        ["POST", edit],
        ["PUT", edit],
      ]),
    );
    expect(unexpected).toEqual([]);
  });
}
