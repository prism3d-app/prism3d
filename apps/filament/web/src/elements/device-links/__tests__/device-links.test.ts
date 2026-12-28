import { expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/dom";
import {
  accessory,
  candidate,
  core,
  dryer,
  meter,
  plug,
  powerRevision,
  shelf,
} from "../../../../../../../shared/web/__tests__/device-fixture";
import { bindingTest, buttons } from "../../../../../../../shared/web/__tests__/device-links";
import { element } from "../device-links";

if (!customElements.get("filament-device-links")) customElements.define("filament-device-links", element);
const press = buttons((name) => screen.findByRole("button", { name }));

test("a shelf can receive HomeKit humidity but not meter power or control", async () => {
  const kit = bindingTest(new element(), "filament", candidate(plug, "switch"));
  await waitFor(() =>
    expect(kit.element.querySelector("[data-state]")?.getAttribute("data-state")).toBe("incompatible"),
  );
  kit.open(candidate(meter, "power"));
  await screen.findByRole("button", { name: "Sunlu dryer" });
  expect(screen.queryByRole("button", { name: "Dry storage shelf" })).toBeNull();
  kit.open(candidate(accessory, "humidity"));
  await press("Dry storage shelf");
  expect(kit.edits).toEqual([]);
  await press("Link reading");
  await screen.findByRole("button", { name: "Reload links" });
  expect(screen.getByRole("alert").dataset["code"]).toBe("changed");
  kit.connections.push(accessory);
  await press("Reload links");
  kit.open(candidate(accessory, "humidity"));
  await press("Dry storage shelf", "Link reading");
  await waitFor(() => expect(screen.getByRole("status").dataset["state"]).toBe("saved"));
  expect(kit.edits).toEqual([
    [
      {
        resource: shelf,
        capability: "humidity",
        expected: null,
        selection: {
          revision: "config-accessory",
          endpoint: {
            source: "accessory",
            generation: "generation-accessory",
            device: "device-accessory",
            capability: "humidity",
            channel: "channel-humidity",
          },
        },
      },
    ],
  ]);
});

test("explicit replacement preserves the reviewed assignment and exact selected target", async () => {
  const kit = bindingTest(new element(), "filament", candidate(core, "power"));
  await press("Sunlu dryer", "Cancel");
  expect(kit.edits).toEqual([]);
  kit.open(candidate(core, "power"));
  await press("Sunlu dryer", "Replace link", "Done");
  expect(kit.edits).toEqual([
    [
      {
        resource: dryer,
        capability: "power",
        expected: powerRevision,
        selection: {
          revision: "config-core",
          endpoint: {
            source: "core",
            generation: "generation-core",
            device: "device-core",
            capability: "power",
            channel: "channel-power",
          },
        },
      },
    ],
  ]);
});
