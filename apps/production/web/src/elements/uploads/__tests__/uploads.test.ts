import { expect, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { screen } from "@testing-library/dom";
import { element, type ProductionUploads } from "../uploads";

customElements.define("production-uploads", element);

function page(options: ConstructorParameters<typeof BrowserRuntime>[0]) {
  const outlet = document.createElement("production-uploads") as ProductionUploads;
  outlet.runtime = new BrowserRuntime(options);
  document.body.append(outlet);
  return outlet;
}

const projects = { id: "projects", apiBase: "/api/projects/" };

test("without Projects the upload page explains its absence and links back to Print queue", async () => {
  page({ installed: [] });
  const unavailable = await screen.findByText("Print uploads are not available on this installation.");
  expect(unavailable.getAttribute("role")).toBe("alert");
  expect(screen.getByRole("link", { name: "Print queue" }).getAttribute("href")).toBe("/printers/queue");
});

test("a failed upload publication doesn't leave the page loading", async () => {
  page({
    installed: [projects],
    placeElement: async () => {
      throw new Error("The stylesheet is missing");
    },
  });
  const failure = await screen.findByText("Could not load Print uploads. Reload the page to try again.");
  expect(failure.getAttribute("role")).toBe("alert");
  expect(screen.queryByRole("status")).toBeNull();
});

test("leaving a loading visit discards its placement rather than mounting it on return", async () => {
  const old = Promise.withResolvers<HTMLElement>();
  const next = Promise.withResolvers<HTMLElement>();
  const visits = [old, next];
  const outlet = page({
    installed: [projects],
    placeElement: (_owner, _tag) => {
      const visit = visits.shift();
      if (!visit) throw new Error("Unexpected placement");
      return visit.promise;
    },
  });
  await screen.findByRole("status");
  outlet.remove();
  document.body.append(outlet);
  const previous = document.createElement("div");
  old.resolve(previous);
  const current = document.createElement("div");
  current.textContent = "Private uploads for this visit";
  next.resolve(current);
  await screen.findByText("Private uploads for this visit");
  expect(previous.isConnected).toBe(false);
});
