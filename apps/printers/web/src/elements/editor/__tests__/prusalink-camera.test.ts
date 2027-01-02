import { afterEach, expect, test } from "bun:test";
import { fireEvent, waitFor } from "@testing-library/dom";
import { choose, cleanEditorFixtures, click, closed, enter, mount, status, submit } from "./fixture";

afterEach(cleanEditorFixtures);

const create = "POST /api/printers/";
const cameraTest = "POST /api/printers/camera/test";
const buddy = "Buddy3D camera";
const buddyIp = "Buddy3D camera IP";
const address = "printer.invalid";
const token = "fixture-key";

async function addPrusaLink() {
  const view = mount({
    routes: {
      [create]: () => status(201),
      "GET /api/printers/usb-cameras": () => Response.json({ devices: [{ id: "fixture-usb", name: "Bench USB" }] }),
    },
  });
  await view.screen.findByRole("combobox", { name: "Model" });
  await choose(view, "Printer type", /Prusa CORE One/);
  await click(view, "PrusaLink");
  enter(view, "Printer name", "Bench");
  enter(view, "Address", address);
  enter(view, "API key", token);
  return view;
}

test("a new PrusaLink shares the Buddy3D feed as a standard camera URL separate from the printer address", async () => {
  const view = await addPrusaLink();
  expect(view.screen.getByRole("radio", { name: "Camera URL" })).toHaveProperty("checked", true);
  expect(view.screen.queryByRole("textbox", { name: buddyIp })).toBeNull();
  await click(view, buddy, "radio");
  const group = view.screen.getByRole("group", { name: "Camera" });
  const descriptionId = group.getAttribute("aria-describedby");
  const description = descriptionId ? view.doc.getElementById(descriptionId) : null;
  expect(description?.dataset["audience"]).toBe("workshop");
  expect(description?.textContent?.trim()).not.toBe("");
  enter(view, buddyIp, " 192.168.9.72 ");
  enter(view, "Snapshot URL (optional)", "https://still.invalid/photo.jpg");
  fireEvent.change(view.screen.getByRole("combobox", { name: "Camera rotation" }), { target: { value: "90" } });
  await submit(view, "Connect");
  await closed(view);
  expect(view.sent(create)).toEqual([
    {
      name: "Bench",
      address,
      token,
      location: "",
      model: "prusa-xl",
      camera: "rtsp://192.168.9.72/live",
      snapshot_url: "https://still.invalid/photo.jpg",
      camera_rotation: 90,
    },
  ]);
});

test("selecting Buddy3D requires a valid private camera address before connecting", async () => {
  const view = await addPrusaLink();
  await click(view, buddy, "radio");
  const input = view.screen.getByRole<HTMLInputElement>("textbox", { name: buddyIp });
  expect(input.required).toBe(true);
  await submit(view, "Connect");
  expect(view.sent(create)).toEqual([]);
  for (const invalid of ["   ", "203.0.113.9", "192.168.09.72", "rtsp://user:pass@192.168.9.72/live"]) {
    enter(view, buddyIp, invalid);
    await view.control.updateComplete;
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await submit(view, "Connect");
    expect(view.sent(create)).toEqual([]);
  }
  enter(view, buddyIp, "RTSP://172.20.9.72:554/live");
  await view.control.updateComplete;
  expect(input.getAttribute("aria-invalid")).toBeNull();
  await submit(view, "Connect");
  await closed(view);
  expect(view.sent(create)).toEqual([expect.objectContaining({ camera: "rtsp://172.20.9.72/live" })]);
});

test("Buddy3D can retry the shared camera test without sending the printer address or key", async () => {
  const view = await addPrusaLink();
  view.route(cameraTest, () => Response.json({ error: "unreachable" }, { status: 502 }));
  await click(view, buddy, "radio");
  expect(view.screen.queryByRole("button", { name: "Test camera" })).toBeNull();
  enter(view, buddyIp, "10.9.0.72");
  await click(view, "Test camera");
  await waitFor(() => expect(view.screen.getByRole("status").dataset["outcome"]).toBe("unreachable"));
  enter(view, buddyIp, "10.9.0.73");
  await view.control.updateComplete;
  expect(view.screen.getByRole("status").dataset["outcome"]).toBeUndefined();
  view.route(cameraTest, () => Response.json({ kind: "rtsp", width: 1280, height: 720, bytes: 1234, elapsed_ms: 50 }));
  await click(view, "Test camera");
  await waitFor(() => expect(view.screen.getByRole("status").dataset["outcome"]).toBe("received"));
  expect(view.sent(cameraTest)).toEqual([
    { source: "url", camera_kind: "auto", camera: "rtsp://10.9.0.72/live" },
    { source: "url", camera_kind: "auto", camera: "rtsp://10.9.0.73/live" },
  ]);
});

test("switching from Buddy3D to Camera URL saves only the manually entered URL", async () => {
  const view = await addPrusaLink();
  await click(view, buddy, "radio");
  enter(view, buddyIp, "192.168.9.72");
  await click(view, "Camera URL", "radio");
  expect(view.screen.queryByRole("textbox", { name: buddyIp })).toBeNull();
  enter(view, "Camera URL (optional)", "rtsp://camera.invalid/live");
  await submit(view, "Connect");
  await closed(view);
  expect(view.sent(create)).toEqual([expect.objectContaining({ camera: "rtsp://camera.invalid/live" })]);
});

test("switching from Buddy3D to USB saves the device without a camera URL", async () => {
  const view = await addPrusaLink();
  await click(view, buddy, "radio");
  enter(view, buddyIp, "192.168.9.72");
  await click(view, "USB camera", "radio");
  await view.screen.findByRole("option", { name: "Bench USB" });
  fireEvent.change(view.screen.getByRole("combobox", { name: "USB device" }), { target: { value: "fixture-usb" } });
  await submit(view, "Connect");
  await closed(view);
  const [draft] = view.sent(create);
  expect(draft).toEqual(expect.objectContaining({ camera_source: "usb:fixture-usb" }));
  expect(draft).not.toHaveProperty("camera");
});
