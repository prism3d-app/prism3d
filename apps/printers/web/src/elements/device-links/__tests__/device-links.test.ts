import { expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/dom";
import { accessory, candidate, plug } from "../../../../../../../shared/web/__tests__/device-fixture";
import { bindingTest, buttons } from "../../../../../../../shared/web/__tests__/device-links";
import { element } from "../device-links";

customElements.define("printers-device-links", element);
const press = buttons((name) => screen.findByRole("button", { name }));

test("a printer requires separate switch confirmation and cannot take humidity", async () => {
  const kit = bindingTest(new element(), "printers", candidate(accessory, "humidity"));
  await waitFor(() =>
    expect(kit.element.querySelector("[data-state]")?.getAttribute("data-state")).toBe("incompatible"),
  );
  kit.open(candidate(plug, "switch"));
  await press("Atlas");
  await screen.findByRole("button", { name: "Confirm link" });
  expect(kit.edits).toEqual([]);
  await press("Confirm link", "Done");
  expect(kit.edits).toEqual([
    [
      {
        resource: "printer",
        capability: "switch",
        expected: null,
        selection: {
          revision: "config-outlet",
          endpoint: {
            source: "outlet",
            generation: "generation-outlet",
            device: "device-outlet",
            capability: "switch",
            channel: "channel-switch",
          },
        },
      },
    ],
  ]);
});

test("a conflicting outlet does not fall back to a meter", async () => {
  const kit = bindingTest(new element(), "printers", candidate(plug, "switch"));
  kit.fault.edit = "conflict";
  await press("Atlas", "Confirm link");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("conflict");
  expect(kit.edits).toEqual([]);
});
