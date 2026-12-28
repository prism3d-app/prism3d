import { expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { element } from "../start";

customElements.define("cad-start", element);

test("Blank design asks the page for one", async () => {
  const start = new element();
  document.body.append(start);
  await start.updateComplete;
  let asked = 0;
  document.body.addEventListener("cad-blank", () => {
    asked += 1;
  });
  fireEvent.click(within(start).getByRole("button", { name: "Blank design" }));
  expect(asked).toBe(1);
});
