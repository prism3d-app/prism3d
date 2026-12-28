import { expect, mock, test } from "bun:test";
import { render } from "lit";
import { measurePanel } from "../measure-panel";

test("shows the owner's values and copies the displayed value and unit", () => {
  const container = document.createElement("div");
  const value = { label: "Length", text: "1.25 in" };
  const copy = mock();
  render(measurePanel({ names: ["Front edge"], values: [value], copy }), container);
  const panel = container.querySelector("section[aria-label=Measure]");
  expect(panel?.querySelector(".viewport-view-measure-part")?.textContent).toBe("Front edge");
  expect(panel?.querySelector("dd")?.textContent).toBe("1.25 in");
  panel?.querySelector<HTMLButtonElement>('button[aria-label="Copy length"]')?.click();
  expect(copy).toHaveBeenCalledWith(value);
});

test("a panel without a measurement has guidance but no copy action", () => {
  const container = document.createElement("div");
  render(measurePanel({ names: [], values: [], note: "Pick a part.", copy: mock() }), container);
  expect(container.querySelector("p")?.textContent).toBe("Pick a part.");
  expect(container.querySelector("button")).toBeNull();
});
