import { afterEach, expect, mock, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import { render } from "lit";
import { type BrowserEngineRow, browserEngineCard } from "../browser-engines";

afterEach(() => document.body.replaceChildren());

const engine: BrowserEngineRow = {
  distributionId: "fixture-engine",
  name: "Fixture engine",
  enabled: false,
  restriction: null,
  targets: [{ printer: "Test printer", nozzleMicrons: 400 }],
};

test("Settings shows the empty, unavailable and loading states separately", () => {
  const retry = mock();
  const change = mock();
  const host = document.createElement("div");
  document.body.append(host);
  render(browserEngineCard({ status: "loading" }, ""), host);
  expect(within(screen.getByRole("status")).getByText("Loading browser engine settings…")).toBeDefined();
  render(browserEngineCard({ status: "unavailable", retry }, ""), host);
  expect(within(screen.getByRole("alert")).getByText("Browser engine settings are unavailable.")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalledTimes(1);
  render(browserEngineCard({ status: "ready", rows: [], saving: false, change }, ""), host);
  expect(screen.getByText(/No browser engines are available here/)).toBeDefined();
  expect(screen.queryByRole("switch")).toBeNull();
});

test("one or no allowed engines can be selected while restricted choices cannot be enabled", () => {
  const change = mock();
  const host = document.createElement("div");
  document.body.append(host);
  const locked = {
    ...engine,
    distributionId: "restricted",
    name: "Restricted fixture",
    restriction: "policy",
  } as const;
  const draw = (rows: readonly BrowserEngineRow[], saving = false) =>
    render(browserEngineCard({ status: "ready", rows, saving, change }, ""), host);
  draw([engine, locked]);
  expect(screen.getByText(/No browser engines enabled/)).toBeDefined();
  const allowed = screen.getByRole("switch", { name: "Fixture engine", description: "Test printer · 0.4 mm" });
  const restricted = screen.getByRole("switch", {
    name: "Restricted fixture",
    description: /Restricted by host policy/,
  });
  expect(restricted).toHaveProperty("disabled", true);
  expect(restricted.getAttribute("aria-disabled")).toBe("true");
  fireEvent.click(restricted);
  expect(change).not.toHaveBeenCalled();
  fireEvent.click(allowed);
  expect(change.mock.calls).toEqual([["fixture-engine", true]]);
  allowed.focus();
  draw([{ ...engine, enabled: true }, locked], true);
  expect(allowed.getAttribute("aria-checked")).toBe("true");
  expect(allowed.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(allowed);
  fireEvent.click(allowed);
  expect(change).toHaveBeenCalledTimes(1);
  draw([{ ...engine, enabled: true }, locked]);
  fireEvent.click(allowed);
  expect(change.mock.calls).toEqual([
    ["fixture-engine", true],
    ["fixture-engine", false],
  ]);
});

test("a previously enabled engine whose metadata disappeared can only be cleared", () => {
  const change = mock();
  const view = { status: "ready", saving: false, change } as const;
  const row = { ...engine, enabled: true, restriction: "missing" } as const;
  const host = document.createElement("div");
  document.body.append(host);
  render(browserEngineCard({ ...view, rows: [row] }, ""), host);
  expect(screen.getByText(/None of your enabled browser engines can be used here/)).toBeDefined();
  const saved = screen.getByRole("switch", { name: engine.name, description: /no longer available/ });
  expect(saved.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(saved);
  expect(change.mock.calls).toEqual([["fixture-engine", false]]);
  render(browserEngineCard({ ...view, rows: [{ ...row, enabled: false }] }, ""), host);
  expect(saved).toHaveProperty("disabled", true);
  expect(saved.getAttribute("aria-disabled")).toBe("true");
});

test("distribution IDs ending in details keep distinct switch names and descriptions", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const rows = [
    { ...engine, distributionId: "one", name: "Engine One" },
    {
      ...engine,
      distributionId: "one-details",
      name: "Engine One Details",
      targets: [{ printer: "Other printer", nozzleMicrons: 600 }],
    },
  ];
  render(browserEngineCard({ status: "ready", rows, saving: false, change: mock() }, ""), host);
  const first = screen.getByRole("switch", { name: "Engine One", description: "Test printer · 0.4 mm" });
  const second = screen.getByRole("switch", { name: "Engine One Details", description: "Other printer · 0.6 mm" });
  const ids = [first, second].flatMap((item) =>
    ["aria-labelledby", "aria-describedby"].map((attribute) => item.getAttribute(attribute)),
  );
  expect(new Set(ids).size).toBe(4);
});
