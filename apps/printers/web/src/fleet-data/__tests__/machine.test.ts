import { expect, test } from "bun:test";
import { render } from "lit";
import { machine } from "../machine";
import type { Drawing } from "../printers";

function draw(id: string, drawing: Drawing, reported?: number) {
  const holder = document.createElement("div");
  render(machine({ id, drawing }, 88, "machine", reported), holder);
  const art = holder.querySelector("svg");
  if (!art) throw new Error("no illustration");
  const painted = [...art.querySelectorAll("[fill], [stroke]")].flatMap((part) => [
    part.getAttribute("fill"),
    part.getAttribute("stroke"),
  ]);
  return {
    variant: art.getAttribute("data-drawing"),
    colors: new Set(painted.filter(Boolean)),
    places: art.querySelectorAll(".rack-place").length,
  };
}

test("a printer takes its colours from the catalog and keeps the workshop's when it has none", () => {
  expect(draw("prusa-mk4s", "open-frame").colors).toEqual(new Set(["var(--muted)", "#000000", "#fd5000"]));
  expect(draw("prusa-mk4", "open-frame").colors).toEqual(new Set(["var(--muted)", "#9E4524"]));
  expect(draw("other-moonraker", "single").colors).toEqual(new Set(["#E8E2D8", "#9E4524"]));
  expect(draw("bambu-x1", "enclosed").colors).toEqual(new Set(["var(--muted)", "#36312E", "#BE8058"]));
});

test("an accent that would vanish on its body is drawn in a grey that shows", () => {
  expect(draw("bambu-p1s", "enclosed").colors).toEqual(new Set(["var(--muted)", "#3b3d40", "#8A8D91"]));
  expect(draw("bambu-x1c", "enclosed").colors).toEqual(new Set(["var(--muted)", "#b5b7ba", "#424447"]));
});

test("the catalog's tools choose the variant", () => {
  expect(draw("bambu-h2d", "enclosed").variant).toBe("dual-nozzle");
  expect(draw("bambu-h2c", "toolchanger").variant).toBe("nozzle-changer");
  expect(draw("bambu-h3c", "toolchanger").variant).toBe("toolchanger");
  expect(draw("prusa-xl", "open-toolchanger").variant).toBe("open-toolchanger");
  expect(draw("bambu-p1s", "enclosed").variant).toBe("enclosed");
});

test("a rack has the places the printer reports, or as many as its model holds", () => {
  expect(draw("bambu-h3c", "toolchanger", 7).places).toBe(7);
  expect(draw("bambu-h3c", "toolchanger").places).toBe(9);
  expect(draw("snapmaker-u1", "open-toolchanger", 4).places).toBe(4);
  // One heater may be all a connection reports, which says nothing about the rack.
  expect(draw("prusa-xl", "open-toolchanger", 1).places).toBe(5);
  expect(draw("unlisted", "toolchanger").places).toBe(4);
});

test("a model the catalog alone describes is drawn with its tools", () => {
  expect(draw("bambu-x2d", "single").variant).toBe("dual-nozzle");
  expect(draw("prusa-core-one-plus-gen2-indx", "toolchanger").places).toBe(8);
});
