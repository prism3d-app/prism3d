import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { choose, cleanEditorFixtures, click, enter, error, local, mount, status, submit, type View } from "./fixture";

afterEach(cleanEditorFixtures);

const account = {
  id: "67156da3-620e-499c-889b-8359d95ddd16",
  revision: "1896056c-abd2-4660-9835-8a297c78f4b4",
  name: "Garage account",
  status: "connected",
  checked_at: "2025-01-01T12:00:00Z",
  prusa_connect_verified: true,
  printables_verified: false,
};
const cloud = { id: "xl", organization_id: null, name: "Blue XL", model: "XL", online: true, state: "Idle" };
const other = { ...cloud, id: "mini", name: "Red MINI+", model: "MINI+" };
const check = (printer: typeof cloud) => ({
  id: printer.id,
  organization_id: printer.organization_id,
  status: "passed",
  proof: `fixture-${printer.id}`,
});
const blue = { id: "xl", organization_id: null, proof: "fixture-xl", name: "Blue XL", location: null };
const red = { id: "mini", organization_id: null, proof: "fixture-mini", name: "Red MINI+", location: null };
const enroll = "POST /api/connected-accounts/prusa/enroll";
const sharing = "Add PrusaLink and share with the workshop";
const different = "Use a different name or location for the workshop";
const privateCamera = "Buddy3D camera IP (optional)";
const sharedCamera = "Camera URL or Buddy3D IP (optional)";
const fixtureKey = "fake-test-key";

async function setup({ batch = false, matched = false, returned = false, modelsUnavailable = false } = {}) {
  const printers = batch ? [cloud, other] : [cloud];
  const view = mount({
    ...(returned && { mode: "prusa-return", search: `?prusa=connected&prusa_id=${account.id}` }),
    routes: {
      ...(modelsUnavailable && { "GET /api/printer-models": () => status(503) }),
      "GET /api/connected-accounts/prusa": () => Response.json({ enabled: true, connections: [account] }),
      "POST /api/connected-accounts/prusa/printers": () => Response.json({ printers, truncated: false }),
      "POST /api/connected-accounts/prusa/test-printers": () =>
        Response.json({
          results: printers.map((printer) => ({
            ...check(printer),
            ...(matched && { local_id: local.id, local_name: local.name }),
          })),
        }),
      [enroll]: () => status(204),
    },
  });
  if (!returned) {
    await choose(view, "Printer type", /^Prusa\b/);
    await click(view, "Prusa Connect");
    await click(view, /Garage account/);
  }
  await click(view, "Select all available");
  await click(view, "Test selected");
  await click(view, batch ? "Continue with 2 printers" : "Continue with 1 printer");
  return view;
}

async function workshopDetails(view: View) {
  expect(view.screen.getByRole("combobox", { name: "Model" })).toHaveProperty("value", "prusa-xl");
  enter(view, "PrusaLink address", "prusa.invalid");
  enter(view, "PrusaLink API key", fixtureKey);
  await click(view, different, "checkbox");
  enter(view, "Shared name", " Shared machine ");
  enter(view, "Shared location (optional)", " Print room ");
}

test("workshop labels follow edits until overridden and revert to the current values when unchecked", async () => {
  const view = await setup({ returned: true });
  enter(view, "Printer name", "Studio XL");
  await click(view, sharing, "checkbox");
  expect(view.screen.queryByLabelText("Shared name")).toBeNull();
  expect(view.screen.queryByLabelText("Shared location (optional)")).toBeNull();
  const preview = () => view.screen.getByRole("status", { name: "Workshop name and location" }).textContent;
  expect(preview()).toBe("Studio XL");
  enter(view, "Location (optional)", "Garage");
  await view.control.updateComplete;
  expect(preview()).toBe("Studio XL · Garage");
  await click(view, different, "checkbox");
  expect(view.screen.getByLabelText("Shared name")).toHaveProperty("value", "Studio XL");
  expect(view.screen.getByLabelText("Shared location (optional)")).toHaveProperty("value", "Garage");
  enter(view, "PrusaLink address", "prusa.invalid");
  enter(view, "PrusaLink API key", fixtureKey);
  enter(view, "Shared name", "   ");
  await view.control.updateComplete;
  expect(view.screen.getByRole("button", { name: "Review" })).toHaveProperty("disabled", true);
  enter(view, "Shared location (optional)", "Office");
  enter(view, "Printer name", "Blue XL");
  await click(view, different, "checkbox");
  expect(view.screen.queryByLabelText("Shared name")).toBeNull();
  expect(preview()).toBe("Blue XL · Garage");
  enter(view, "Printer name", " ");
  await view.control.updateComplete;
  expect(view.screen.getByRole("button", { name: "Review" })).toHaveProperty("disabled", true);
  expect(view.screen.queryByRole("status", { name: "Workshop name and location" })).toBeNull();
  enter(view, "Printer name", " New XL ");
  enter(view, "Location (optional)", " Lab ");
  await view.control.updateComplete;
  expect(preview()).toBe("New XL · Lab");
  await submit(view, "Review");
  await click(view, "Save and share 1 printer");
  expect(view.sent(enroll)).toEqual([
    {
      id: account.id,
      revision: account.revision,
      printers: [
        {
          ...blue,
          name: "New XL",
          location: "Lab",
          local: {
            name: "New XL",
            location: "Lab",
            address: "prusa.invalid",
            model: "prusa-xl",
            token: fixtureKey,
            share_with_workshop: true,
          },
        },
      ],
    },
  ]);
});

test("one enrollment can save shared PrusaLink plus a Buddy3D camera and leave another printer private", async () => {
  const view = await setup({ batch: true });
  const first = within(view.screen.getByRole("group", { name: "Blue XL" }));
  const toggle = first.getByRole("checkbox", { name: sharing });
  expect(toggle).toHaveProperty("checked", false);
  expect(view.screen.queryByLabelText("PrusaLink API key")).toBeNull();
  expect(first.getByLabelText(privateCamera)).toHaveProperty("value", "");
  fireEvent.click(toggle);
  await view.control.updateComplete;
  await workshopDetails(view);
  enter(view, sharedCamera, "192.168.1.72");
  await view.control.updateComplete;
  await submit(view, "Review");
  expect(view.sent(enroll)).toEqual([]);
  expect(view.screen.queryByLabelText("PrusaLink API key")).toBeNull();
  await click(view, "Back");
  expect(view.screen.getByLabelText("PrusaLink API key")).toHaveProperty("value", fixtureKey);
  await submit(view, "Review");
  await click(view, "Save 2 printers");
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll)).toEqual([
    {
      id: account.id,
      revision: account.revision,
      printers: [
        {
          ...blue,
          local: {
            name: "Shared machine",
            location: "Print room",
            address: "prusa.invalid",
            model: "prusa-xl",
            token: fixtureKey,
            camera: "rtsp://192.168.1.72/live",
            share_with_workshop: true,
          },
        },
        red,
      ],
    },
  ]);
});

test("enrollment after sign-in can add a private Buddy3D camera without sharing the printer", async () => {
  const view = await setup({ returned: true });
  enter(view, privateCamera, "203.0.113.11");
  await waitFor(() => expect(view.screen.getByLabelText(privateCamera).getAttribute("aria-invalid")).toBe("true"));
  expect(view.screen.getByRole("button", { name: "Review" })).toHaveProperty("disabled", true);
  enter(view, privateCamera, "10.0.0.72");
  await view.control.updateComplete;
  await submit(view, "Review");
  await click(view, "Add 1 printer");
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll)).toEqual([
    { id: account.id, revision: account.revision, printers: [{ ...blue, buddy_camera: "10.0.0.72" }] },
  ]);
});

test("changing whether a camera is shared never reuses its address or saves discarded local credentials", async () => {
  const view = await setup();
  enter(view, privateCamera, "192.168.1.72");
  await click(view, sharing, "checkbox");
  expect(view.screen.getByLabelText(sharedCamera)).toHaveProperty("value", "");
  await workshopDetails(view);
  enter(view, sharedCamera, "http://camera.invalid/snapshot");
  await click(view, sharing, "checkbox");
  expect(view.screen.getByLabelText(privateCamera)).toHaveProperty("value", "");
  expect(view.screen.queryByLabelText("PrusaLink API key")).toBeNull();
  await submit(view, "Review");
  await click(view, "Add 1 printer");
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll)).toEqual([{ id: account.id, revision: account.revision, printers: [blue] }]);
});

test("hardware mismatch keeps the enrollment editable so a corrected connection and IP camera can be saved", async () => {
  const view = await setup();
  await click(view, sharing, "checkbox");
  await workshopDetails(view);
  enter(view, sharedCamera, "file:///tmp/camera");
  await waitFor(() => expect(view.screen.getByLabelText(sharedCamera).getAttribute("aria-invalid")).toBe("true"));
  expect(view.screen.getByRole("button", { name: "Review" })).toHaveProperty("disabled", true);
  enter(view, sharedCamera, "http://camera.invalid/snapshot");
  await view.control.updateComplete;
  await submit(view, "Review");
  view.route(enroll, () => Response.json({ code: "prusa_identity_mismatch" }, { status: 409 }));
  await click(view, "Save and share 1 printer");
  await error(view, "prusa_identity_mismatch");
  await click(view, "Back");
  expect(view.screen.getByLabelText(sharedCamera)).toHaveProperty("value", "http://camera.invalid/snapshot");
  enter(view, "PrusaLink address", "correct-prusa.invalid");
  await view.control.updateComplete;
  await submit(view, "Review");
  view.route(enroll, () => status(204));
  await click(view, "Save and share 1 printer");
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll).at(-1)).toEqual(
    expect.objectContaining({
      printers: [
        {
          ...blue,
          local: {
            name: "Shared machine",
            location: "Print room",
            model: "prusa-xl",
            address: "correct-prusa.invalid",
            camera: "http://camera.invalid/snapshot",
            token: fixtureKey,
            share_with_workshop: true,
          },
        },
      ],
    }),
  );
});

test("a matched workshop printer can gain a private Buddy3D feed without changing the workshop setup", async () => {
  const view = await setup({ matched: true });
  expect(view.screen.queryByRole("checkbox", { name: sharing })).toBeNull();
  enter(view, privateCamera, "10.0.0.72");
  await view.control.updateComplete;
  await submit(view, "Review");
  await click(view, `Link to ${local.name}`);
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll)).toEqual([
    {
      id: account.id,
      revision: account.revision,
      printers: [{ ...blue, local_id: local.id, buddy_camera: "10.0.0.72" }],
    },
  ]);
});

test("losing permission to share lets the owner go back and add only Prusa Connect", async () => {
  const view = await setup();
  await click(view, sharing, "checkbox");
  await workshopDetails(view);
  await view.control.updateComplete;
  await submit(view, "Review");
  view.route(enroll, () => status(403));
  await click(view, "Save and share 1 printer");
  await error(view, "admin_required");
  expect(view.screen.queryByRole("button", { name: "Done" })).toBeNull();
  await click(view, "Back");
  await click(view, sharing, "checkbox");
  await submit(view, "Review");
  view.route(enroll, () => status(204));
  await click(view, "Add 1 printer");
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll).at(-1)).toEqual({ id: account.id, revision: account.revision, printers: [blue] });
});

test("a missing model catalog blocks only workshop PrusaLink setup", async () => {
  const view = await setup({ returned: true, modelsUnavailable: true });
  expect(view.screen.getByRole("checkbox", { name: sharing })).toHaveProperty("disabled", true);
  await submit(view, "Review");
  await click(view, "Add 1 printer");
  await view.screen.findByRole("button", { name: "Done" });
  expect(view.sent(enroll)).toEqual([{ id: account.id, revision: account.revision, printers: [blue] }]);
});
