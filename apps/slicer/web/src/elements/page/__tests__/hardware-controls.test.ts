import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen } from "@testing-library/dom";
import { render } from "lit";
import { type PhysicalTargetSelection, targetModel } from "../../../physical-target/selection";
import { HardwareControls } from "../hardware-controls";
import { sourceSettings } from "../source-settings";

function fixture(target: PhysicalTargetSelection | null = null) {
  const host = document.createElement("div");
  document.body.append(host);
  const view = new HardwareControls(host);
  const settings = document.createElement("div");
  host.append(settings);
  const model = {
    get physicalTarget() {
      return target;
    },
    setPhysicalTarget(next: PhysicalTargetSelection | null) {
      target = next;
      return true;
    },
  };
  const draw = (readOnly = false) =>
    render(
      sourceSettings(
        undefined,
        undefined,
        "STL · Local file",
        view.render(model, readOnly, [
          [0, 0],
          [270, 0],
          [270, 270],
          [0, 270],
        ]),
      ),
      settings,
    );
  draw();
  return { model, view, draw };
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const u1 = "snapmaker-u1";

afterEach(() => document.body.replaceChildren());

test("printer search suggests but never selects a match for the imported plate size", () => {
  const { model, draw } = fixture();
  const opener = button("Printer: Choose a printer");
  opener.click();
  expect(screen.getByText("Matches this file’s plate size")).toBeDefined();
  const search = screen.getByRole("searchbox", { name: "Search printers" });
  fireEvent.input(search, { target: { value: "abcdefg" } });
  expect(screen.getByText("No printers match.")).toBeDefined();
  expect(model.physicalTarget).toBeNull();
  fireEvent.keyDown(search, { key: "ArrowLeft" });
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  opener.click();
  fireEvent.input(screen.getByRole("searchbox"), { target: { value: "p1s" } });
  button(/P1S/).click();
  expect(model.physicalTarget).toEqual({ modelId: "bambu-p1s", nozzleId: null, surfaceId: null });
  draw();
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a nozzle picker constrains type by size before storing the explicit choice", () => {
  const { model, draw } = fixture({ modelId: u1, surfaceId: null, nozzleId: null });
  button("Nozzle: Not chosen").click();
  button("0.4 mm").click();
  expect(button(/Stainless Steel/)).toBeDefined();
  button("0.6 mm").click();
  expect(screen.queryByRole("button", { name: /Stainless Steel/ })).toBeNull();
  const hardened = targetModel(u1)?.nozzles.find(
    ({ diameterMicrons, material }) => diameterMicrons === 600 && material === "hardened-steel",
  );
  expect(hardened).toBeDefined();
  button(/Hardened Steel/).click();
  expect(model.physicalTarget?.nozzleId).toBe(hardened?.id);
  draw();
  button(/Nozzle: 0.6 mm/).click();
  button("I don’t know").click();
  expect(model.physicalTarget?.nozzleId).toBeNull();
});

test("a new printer clears incompatible choices without replacing them and can be reset", () => {
  const { model, draw, view } = fixture({
    modelId: u1,
    surfaceId: null,
    nozzleId: "old-nozzle",
  });
  button("Build plate: Not chosen").click();
  button(/PEI Steel Plate \(Smooth/).click();
  expect(model.physicalTarget?.surfaceId).toBe("snapmaker-u1-smooth-pei-plate");
  draw();
  button(/^Printer:/).click();
  button(/A1 mini/).click();
  draw();
  expect(
    screen.getByText("Choose build plate and nozzle again for this printer. Undo to restore the previous setup."),
  ).toBeDefined();
  button("Build plate: Not chosen").click();
  button(/I don’t know/).click();
  expect(model.physicalTarget?.surfaceId).toBeNull();
  draw(true);
  expect(button("Reset hardware").disabled).toBe(true);
  draw();
  button("Reset hardware").click();
  expect(model.physicalTarget).toBeNull();
  view.clear();
});

test("an unavailable saved target stays distinct from no printer choice", () => {
  const { model, draw, view } = fixture({ modelId: "not-in-release", surfaceId: "old-plate", nozzleId: null });
  expect(button("Printer: Not in the catalog")).toBeDefined();
  expect(button("Build plate: Choose a printer first").disabled).toBe(true);
  button("Printer: Not in the catalog").click();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(model.physicalTarget?.modelId).toBe("not-in-release");
  draw();
  view.clear();
  expect(screen.queryByRole("dialog")).toBeNull();
});
