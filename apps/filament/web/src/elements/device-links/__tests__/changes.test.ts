import { expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { candidate, core, meter, powerRevision } from "../../../../../../../shared/web/__tests__/device-fixture";
import { bindingTest, buttons } from "../../../../../../../shared/web/__tests__/device-links";
import { element as Links } from "../device-links";

if (!customElements.get("filament-device-links")) customElements.define("filament-device-links", Links);
const press = buttons((name) => screen.findByRole("button", { name }));

test("a grouped dormant link shows both states, preserves the initiator and detaches by revision", async () => {
  const kit = bindingTest(new Links(), "filament");
  await press("Spool shelf", "Remove link");
  expect(
    Array.from(kit.element.querySelectorAll<HTMLElement>("[data-capability]"), (node) => node.dataset["state"]),
  ).toEqual(["missing", "stale"]);
  fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
  await kit.element.updateComplete;
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove link" }));
  expect(kit.edits).toEqual([]);
  await press("Change temperature source");
  expect(kit.changed()?.assignments.map((item) => item.revision)).toEqual(["cold"]);
  await press("Remove link");
  await screen.findByRole("button", { name: "Cancel" });
  await press("Remove link", "Done");
  expect(kit.edits).toEqual([
    [
      { resource: "spool", capability: "temperature", expected: "cold", selection: null },
      { resource: "spool", capability: "humidity", expected: "humid", selection: null },
    ],
  ]);
});

test("the review stops if the owner replaces a binding", async () => {
  const kit = bindingTest(new Links(), "filament", candidate(core, "power"));
  await press("Sunlu dryer");
  await screen.findByRole("button", { name: "Replace link" });
  const settings = kit.element.settings;
  if (!settings) throw new Error("Missing review");
  kit.element.settings = {
    ...settings,
    devices: {
      ...kit.devices,
      owners: {
        filament: {
          list: async () => ({ data: [] }),
          edit: async () => ({ error: "changed" }),
        },
      },
    },
  };
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("changed");
  expect(screen.queryByRole("button", { name: "Replace link" })).toBeNull();
});

test("a stale second revision leaves both assignments intact and reloads the current shelf", async () => {
  const kit = bindingTest(new Links(), "filament");
  await press("Spool shelf", "Remove link");
  await screen.findByRole("button", { name: "Cancel" });
  const before = kit.records[2];
  if (!before) throw new Error("Missing shelf");
  kit.records[2] = {
    ...before,
    assignments: before.assignments.map((entry) =>
      entry.revision === "humid" ? { ...entry, revision: "new-humidity" } : entry,
    ),
  };
  await press("Remove link");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("changed");
  expect(kit.records[2]?.assignments.map((entry) => entry.revision)).toEqual(["cold", "new-humidity"]);
  await press("Reload links", "Spool shelf", "Change humidity source");
  expect(kit.changed()?.assignments.map((item) => item.revision)).toEqual(["new-humidity"]);
});

test("an owner with only a single-role edit cannot partially detach a group", async () => {
  const kit = bindingTest(new Links(), "filament");
  const single = kit.devices.owners.filament;
  if (!single) throw new Error("Missing owner");
  kit.open(undefined, undefined, { ...kit.devices, owners: { filament: { list: single.list, edit: single.edit } } });
  await press("Spool shelf", "Remove link");
  await screen.findByRole("button", { name: "Cancel" });
  await press("Remove link");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  expect(kit.edits).toEqual([]);
  expect(kit.records[2]?.assignments.map((entry) => entry.revision)).toEqual(["cold", "humid"]);
});

test("revocation during grouped removal clears review and preserves both revisions", async () => {
  const kit = bindingTest(new Links(), "filament");
  await press("Spool shelf", "Remove link");
  await screen.findByRole("button", { name: "Cancel" });
  kit.fault.edit = "denied";
  await press("Remove link");
  await waitFor(() => expect(kit.element.childElementCount).toBe(0));
  expect(kit.records[2]?.assignments.map((entry) => entry.revision)).toEqual(["cold", "humid"]);
});

test("a denied owner read clears the entire contribution", async () => {
  const kit = bindingTest(new Links(), "filament");
  await screen.findByRole("button", { name: "Spool shelf" });
  kit.open(undefined, undefined, {
    ...kit.devices,
    owners: { filament: { list: async () => ({ error: "denied" }), edit: async () => ({ error: "denied" }) } },
  });
  await waitFor(() => expect(kit.element.settings).toBeUndefined());
  expect(screen.queryByRole("button", { name: "Spool shelf" })).toBeNull();
});

test("disconnect cancels an owner edit and its late refusal cannot clear a new review", async () => {
  const kit = bindingTest(new Links(), "filament");
  const started = Promise.withResolvers<AbortSignal>();
  const reply = Promise.withResolvers<{ error: "denied" }>();
  kit.open(candidate(core, "power"), undefined, {
    ...kit.devices,
    owners: {
      filament: {
        list: async () => ({ data: kit.records }),
        edit: async (_, context) => {
          started.resolve(context.signal);
          return reply.promise;
        },
      },
    },
  });
  await press("Sunlu dryer", "Replace link");
  const signal = await started.promise;
  kit.element.remove();
  expect(signal.aborted).toBe(true);
  kit.open();
  document.body.append(kit.element);
  await press("Spool shelf", "Remove link");
  await screen.findByRole("button", { name: "Cancel" });
  reply.resolve({ error: "denied" });
  await kit.runtime.mutate(
    {
      owner: { id: "filament" },
      record: () => ["device-links", kit.records[0]?.id],
      write: async () => null,
    },
    undefined,
  );
  await kit.element.updateComplete;
  expect(screen.getByRole("button", { name: "Cancel" }).isConnected).toBe(true);
  expect(kit.edits).toEqual([]);
});

test("revocation during review clears the target, including a refused mutation", async () => {
  const kit = bindingTest(new Links(), "filament", candidate(meter, "power"));
  await press("Sunlu dryer");
  kit.fault.edit = "denied";
  await press("Replace link");
  await waitFor(() => expect(kit.element.childElementCount).toBe(0));
  expect(kit.records[0]?.assignments[0]?.revision).toBe(powerRevision);
  kit.open();
  await screen.findByRole("button", { name: "Sunlu dryer" });
  kit.runtime.setSession(null);
  await waitFor(() => expect(kit.element.childElementCount).toBe(0));
});

test("unreachable owner is not an empty list and recovers without changing a source", async () => {
  const kit = bindingTest(new Links(), "filament");
  let failed = true;
  kit.open(undefined, undefined, {
    ...kit.devices,
    owners: {
      filament: {
        list: async () => (failed ? { error: "unavailable" } : { data: kit.records }),
        edit: async () => Promise.reject(new Error("lost reply")),
      },
    },
  });
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("unavailable");
  failed = false;
  await press("Try again", "Sunlu dryer", "Remove link");
  await screen.findByRole("button", { name: "Cancel" });
  await press("Remove link");
  expect((await screen.findByRole("alert")).dataset["code"]).toBe("uncertain");
  expect(kit.edits).toEqual([]);
});
