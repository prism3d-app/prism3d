import { expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { screen } from "@testing-library/dom";
import { element, type ProductionPage } from "../page";

customElements.define("production-page", element);

test("a bare Print queue doesn't offer private uploads without Projects", async () => {
  const queue = document.createElement("production-page") as ProductionPage;
  queue.runtime = new BrowserRuntime({ installed: [] });
  document.body.append(queue);
  await screen.findByRole("heading", { name: "Scheduling is not available yet" });
  expect(screen.queryByRole("link", { name: "Open Print uploads" })).toBeNull();
});
