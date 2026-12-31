import { expect, test } from "bun:test";
import { fireEvent, screen } from "@testing-library/dom";
import { html, render } from "lit";
import { overflows, placementTier } from "../placement-overflow";
import { placementToolbar } from "../placement-selection-view";

const box = (width: number): DOMRect =>
  ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: width,
    bottom: 40,
    width,
    height: 40,
    toJSON: () => ({}),
  }) as DOMRect;

test("placement tiers keep a wide or unmeasured toolbar open and fold automatic actions as it narrows", () => {
  expect(placementTier(0)).toBe("full");
  expect(placementTier(1700)).toBe("full");
  expect(placementTier(1440)).toBe("medium");
  expect(placementTier(1220)).toBe("medium");
  expect(placementTier(1060)).toBe("tight");
  expect(placementTier(1024)).toBe("tight");
  expect(placementTier(768)).toBe("icons");
  expect(overflows("full", "reduce")).toBe(false);
  expect(overflows("medium", "reduce")).toBe(true);
  expect(overflows("medium", "orient")).toBe(false);
  expect(overflows("tight", "orient")).toBe(true);
  expect(overflows("icons", "reduce")).toBe(false);
});

test("a short toolbar offers Reduce supports from More and leaves Lay on Face on the bar", () => {
  const host = document.createElement("div");
  host.className = "slicer-page-tools";
  host.getBoundingClientRect = () => box(1060);
  document.body.append(host);
  const extra = html`<button type="button" data-reduce-supports data-key-label="Shift + R">Reduce supports</button>
    <button type="button" data-auto-orient aria-keyshortcuts="O">Auto Orient</button>`;
  render(
    placementToolbar("select", () => undefined, extra),
    host,
  );

  const bar = host.querySelector("slicer-placement-tools");
  const reduce = () => bar?.querySelector<HTMLButtonElement>("[data-reduce-supports]");
  const orient = () => bar?.querySelector<HTMLButtonElement>("[data-auto-orient]");
  expect(screen.getByRole("button", { name: "Lay on Face" }).hidden).toBe(false);
  expect(reduce()?.hidden).toBe(true);
  expect(orient()?.hidden).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "More" }));
  expect(reduce()?.hidden).toBe(false);
  expect(orient()?.hidden).toBe(false);
  expect(bar?.querySelector("[role='menu']")).toBeNull();
  const panel = bar?.querySelector("[data-placement-menu]");
  expect(panel?.contains(reduce() ?? null)).toBe(true);
  expect(panel?.contains(orient() ?? null)).toBe(true);
  fireEvent.keyDown(screen.getByRole("button", { name: "More" }), { key: "ArrowUp" });
  const last = orient();
  if (!last) throw new Error("Missing Auto Orient");
  expect(document.activeElement).toBe(last);
  fireEvent.keyDown(last, { key: "ArrowUp" });
  const focused = reduce();
  if (!focused) throw new Error("Missing Reduce supports");
  expect(document.activeElement).toBe(focused);
  fireEvent.keyDown(focused, { key: "ArrowDown" });
  expect(document.activeElement).toBe(last);
  fireEvent.click(last);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "More" }));
  fireEvent.click(screen.getByRole("button", { name: "More" }));
  reduce()?.removeAttribute("data-key-label");
  reduce()?.removeAttribute("aria-keyshortcuts");
  fireEvent.pointerDown(document.body);
  expect(reduce()?.hidden).toBe(true);
  expect(reduce()?.querySelector("[data-key-hint]")).toBeNull();
});
