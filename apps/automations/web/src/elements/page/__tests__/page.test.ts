import { afterEach, expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { element } from "../page";

afterEach(() => document.body.replaceChildren());

test("Automations says it is coming soon and offers nothing to use yet", async () => {
  customElements.define("automations-page", element);
  const page = new element();
  document.body.append(page);
  await page.updateComplete;
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Automations");
  expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("Automations is coming soon.");
  expect(page.querySelectorAll("a, button, input, select")).toHaveLength(0);
});
