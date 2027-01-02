import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, within } from "@testing-library/dom";
import { ModelReader } from "../../../open/model-reader";
import { useGeneric } from "../../../profiles/__tests__/generic";
import { serverSliceFor } from "../../../server/open-slice";
import type { Profile } from "../../../server/wire";
import {
  attempt,
  button,
  job,
  jobs,
  offer,
  open,
  preparedBytes,
  resetServerSlice,
  settle,
  sha256,
  slice,
  sliced,
  toolpath,
} from "./server-slice-fixture";

const consent = () => button("Slice on your Prism3D server");
const serverPanel = () => within(screen.getByRole("region", { name: "Server slicing" }));
const download = () => screen.getByRole("link", { name: "Download" });
const progress = () => screen.getByRole("progressbar", { name: "Slicing progress" });
const maybeDownload = () => screen.queryByRole("link", { name: "Download" });
const maybePreview = () => screen.queryByRole("button", { name: "Preview" });

afterEach(resetServerSlice);

test.each(["Cancel", "Escape"])(
  "%s dismisses application consent without uploading and returns focus to Slice",
  async (action) => {
    const { page, uploads } = await open();
    slice().focus();
    fireEvent.click(slice());
    await page.updateComplete;

    expect(document.activeElement === consent()).toBe(true);
    expect(slice().hasAttribute("disabled")).toBe(true);
    expect(uploads()).toEqual([]);

    if (action === "Escape") {
      expect(fireEvent.keyDown(consent(), { key: "Escape" })).toBe(false);
    } else {
      const cancel = serverPanel().getByRole("button", { name: "Cancel" });
      cancel.focus();
      fireEvent.click(cancel);
    }
    await page.updateComplete;
    expect(screen.queryByRole("region", { name: "Server slicing" })).toBeNull();
    expect(slice().hasAttribute("disabled")).toBe(false);
    expect(document.activeElement === slice()).toBe(true);
    expect(uploads()).toEqual([]);
  },
);

test("a focused modal owns Escape while server consent is open", async () => {
  const { page, uploads } = await open();
  fireEvent.click(slice());
  await page.updateComplete;
  const confirmation = consent();
  const dialog = document.createElement("dialog");
  const back = document.createElement("button");
  dialog.append(back);
  page.append(dialog);
  dialog.showModal();
  expect(fireEvent.keyDown(back, { key: "Escape" })).toBe(true);
  await page.updateComplete;
  expect(confirmation.isConnected).toBe(true);
  expect(uploads()).toEqual([]);
  dialog.close();
  dialog.remove();
});

const otherOffer: Profile = {
  server: "orca_slicer",
  version: "fixture+two",
  preview: null,
  target: { maker: "other", model: "Example Core", nozzle_microns: 600 },
  settings: {
    slicer: "orca_slicer",
    profiles: {
      printer: "Core 0.6",
      process: "Core detail",
      filaments: ["Core PETG"],
      overrides: { layer_height: "0.24" },
    },
  },
};

test("choosing a server profile and plate uploads only that prepared plate with the chosen native settings", async () => {
  const { page, worker, uploads, submitted, uploadReply } = await open([offer, otherOffer]);
  fireEvent.click(button("Plate 02 Lid"));
  await page.updateComplete;
  expect(button("Plate 02 Lid").getAttribute("aria-pressed")).toBe("true");
  const settings = within(screen.getByRole("region", { name: "Print settings" }));
  const profiles = settings.getByRole("combobox", { name: "Server profile" });
  expect(slice().hasAttribute("disabled")).toBe(true);
  expect((await settings.findByText("File process")).textContent).toBe("File process");

  const core = settings.getByRole("option", { name: "Core detail · OrcaSlicer · Example Core" });
  if (!(core instanceof HTMLOptionElement)) throw new Error("Expected a native profile option");
  fireEvent.change(profiles, { target: { value: core.value } });
  await page.updateComplete;
  expect(core.selected).toBe(true);
  expect(settings.getByText("Core detail").textContent).toBe("Core detail");
  expect(settings.getByText("Core PETG").textContent).toBe("Core PETG");
  expect(settings.queryByText("File process")).toBeNull();
  expect(slice().hasAttribute("disabled")).toBe(false);

  fireEvent.click(button("Full"));
  await page.updateComplete;
  expect(settings.getByText("Core 0.6").isConnected).toBe(true);
  expect(settings.getByText("File process").isConnected).toBe(true);
  expect(core.selected).toBe(true);
  fireEvent.click(slice());
  await page.updateComplete;
  expect(button("Standard").getAttribute("aria-pressed")).toBe("true");
  expect(document.activeElement === consent()).toBe(true);
  fireEvent.click(consent());
  expect(await worker.requested).toBe(2);
  await page.updateComplete;
  expect(profiles.hasAttribute("disabled")).toBe(true);
  expect(slice().hasAttribute("disabled")).toBe(true);
  expect(uploads()).toEqual([]);

  worker.prepare();
  const { address, form, plan } = await submitted;
  expect(plan).toMatchObject({
    request: { choice: otherOffer.server, printer: { target: otherOffer.target }, settings: otherOffer.settings },
    plates: [{ id: address.plate, encoding: "stl", input_bytes: 38, checksum: sha256(preparedBytes) }],
  });
  expect([...form.keys()]).toEqual(["plan", address.plate]);
  const file = form.get(address.plate);
  if (!(file instanceof Blob)) throw new Error("Missing uploaded plate");
  expect(await file.text()).toBe(preparedBytes);
  expect(uploads()[0]?.headers.get("x-prism3d-upload")).toBe("1");
  uploadReply.resolve(job(address, "cancelled", otherOffer));
});

test("a fixed server profile cannot slice over offline edits; reset restores the original server choice", async () => {
  const { page, runtime, uploads } = await open();
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("Missing model");
  useGeneric(model);
  const server = serverSliceFor(runtime, model);
  const key = server.choices.selectedKey;
  expect(model.plans.changeDraft("plate1", "global", "walls", 3)).toBe("changed");
  await page.updateComplete;
  expect(screen.queryByRole("button", { name: "Slice" })).toBeNull();
  expect(server.choices.selectedKey).toBe(key);
  expect(model.plans.changeDraft("plate1", "global", "walls", null)).toBe("changed");
  await page.updateComplete;
  expect(slice().isConnected).toBe(true);
  expect(server.choices.selectedKey).toBe(key);
  expect(uploads()).toEqual([]);
});

test("without any server profiles the original model and its source settings remain accessible", async () => {
  await open([]);
  expect(screen.queryByRole("button", { name: "Slice" })).toBeNull();
  expect(button("Plate 01 Housing").getAttribute("aria-pressed")).toBe("true");
  const settings = within(screen.getByRole("region", { name: "Print settings" }));
  expect(settings.queryByRole("combobox", { name: "Server profile" })).toBeNull();
  expect(settings.getByText("File process").textContent).toBe("File process");
  expect(settings.getByText("File filament").textContent).toBe("File filament");
});

test("a waiting job exposes cancellation, then reports running progress and settles a cancellation", async () => {
  const { http, submit, uploadReply } = await open();
  const address = await submit();
  const status = Promise.withResolvers<ReturnType<typeof job>>();
  const cancellation = Promise.withResolvers<ReturnType<typeof job>>();
  const path = `${jobs}/${address.id}`;
  http.route(`GET ${path}`, () => status.promise);
  http.route(`POST ${path}`, () => cancellation.promise);
  uploadReply.resolve(job(address, "waiting"));
  const cancel = await serverPanel().findByRole("button", { name: "Cancel" });
  expect(serverPanel().queryByRole("progressbar")).toBeNull();
  expect(slice().hasAttribute("disabled")).toBe(true);
  expect(maybeDownload()).toBeNull();

  status.resolve(job(address, { running: 47 }));
  expect((await serverPanel().findByRole("progressbar")).getAttribute("value")).toBe("47");
  expect(progress().getAttribute("max")).toBe("100");
  fireEvent.click(cancel);
  await settle();
  expect(cancel.hasAttribute("disabled")).toBe(true);
  expect(http.sent("POST", path).map(({ body }) => body)).toEqual([{ attempt, change: "cancel" }]);
  cancellation.resolve(job(address, "cancelled"));

  await settle();
  expect(serverPanel().queryByRole("progressbar")).toBeNull();
  expect(serverPanel().queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(slice().hasAttribute("disabled")).toBe(false);
  expect(maybeDownload()).toBeNull();
});

test("a temporary status failure hides stale progress and reconnects to the same job without another upload", async () => {
  const { http, submit, uploadReply, uploads } = await open();
  const address = await submit();
  const path = `${jobs}/${address.id}`;
  const status = Promise.withResolvers<{ status: number }>();
  http.route(`GET ${path}`, () => status.promise);
  uploadReply.resolve(job(address, { running: 18 }));
  await settle();
  expect(progress().getAttribute("value")).toBe("18");

  status.resolve({ status: 503 });
  await settle();
  expect(serverPanel().queryByRole("progressbar")).toBeNull();
  expect(serverPanel().queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(slice().hasAttribute("disabled")).toBe(true);
  expect(maybePreview()).toBeNull();

  http.route(`GET ${path}`, job(address, { running: 63 }));
  expect(
    (await serverPanel().findByRole("progressbar", { name: "Slicing progress" }, { timeout: 3_000 })).getAttribute(
      "value",
    ),
  ).toBe("63");
  expect(serverPanel().getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
  // A transport outage is not consent to send the selected geometry again.
  expect(uploads()).toHaveLength(1);
});

test.each(["unsupported", "too-large"] as const)(
  "a preparation refusal (%s) never uploads the original",
  async (code) => {
    const { page, worker, uploads } = await open();
    fireEvent.click(slice());
    await page.updateComplete;
    fireEvent.click(consent());
    worker.prepare({ status: code });

    expect((await serverPanel().findByRole("alert")).getAttribute("data-error")).toBe(code);
    expect(slice().hasAttribute("disabled")).toBe(false);
    expect(maybeDownload()).toBeNull();
    expect(uploads()).toEqual([]);
  },
);

test("server consent still refuses a known outside occurrence if Slice is invoked directly", async () => {
  const stock: Profile = { ...offer, target: { maker: "other", model: "Snapmaker U1", nozzle_microns: 400 } };
  const { page, runtime, uploads } = await open([stock], undefined, false, undefined, {
    unverified: false,
    outside: [{ part: { source: 0, plate: 1, index: 0 }, name: "Fixture" }],
  });
  expect(slice().hasAttribute("disabled")).toBe(true);
  // Bypass the disabled button to exercise the real preparation boundary.
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("Expected the open model");
  serverSliceFor(runtime, model).confirm("plate1");
  await page.updateComplete;
  fireEvent.click(consent());
  const alert = await serverPanel().findByRole("alert");
  expect(alert.getAttribute("data-error")).toBe("outside-volume");
  expect(within(alert).getByText(/Move the parts inside/)).toBeDefined();
  expect(uploads()).toEqual([]);
});

test.each([
  { code: "unavailable", status: 422, reason: "version_changed" },
  { code: "busy", status: 429 },
  { code: "limit", status: 413 },
  { code: "no_space", status: 507 },
  { code: "upload_timeout", status: 408 },
])("upload refusal $code leaves the plate available to try again", async ({ code, status, reason }) => {
  const { submit, uploadReply } = await open();
  await submit();
  uploadReply.resolve({ status, body: { code, reason } });

  expect((await serverPanel().findByRole("alert")).getAttribute("data-error")).toBe(code);
  expect(slice().hasAttribute("disabled")).toBe(false);
  expect(maybeDownload()).toBeNull();
});

test.each(["invalid_input", "stopped", "timeout"])(
  "a terminal %s job has no result and lets the user slice again",
  async (code) => {
    const { submit, uploadReply } = await open();
    const address = await submit();
    uploadReply.resolve(job(address, { failed: code }));

    expect((await serverPanel().findByRole("alert")).getAttribute("data-error")).toBe(code);
    expect(slice().hasAttribute("disabled")).toBe(false);
    expect(maybeDownload()).toBeNull();
  },
);

test("a job that disappeared is not treated as reconnectable", async () => {
  const { http, submit, uploadReply } = await open();
  const address = await submit();
  http.route(`GET ${jobs}/${address.id}`, { status: 404, body: { code: "not_found" } });
  uploadReply.resolve(job(address, "waiting"));

  expect((await serverPanel().findByRole("alert")).getAttribute("data-error")).toBe("not_found");
  expect(slice().hasAttribute("disabled")).toBe(false);
  expect(maybeDownload()).toBeNull();
});

test("an expired result no longer offers download or preview but can be sliced again", async () => {
  const { submit, uploadReply } = await open();
  const address = await submit();
  uploadReply.resolve(job(address, "slice_again"));
  await settle();

  expect(serverPanel().queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(maybePreview()).toBeNull();
  expect(maybeDownload()).toBeNull();
  expect(slice().hasAttribute("disabled")).toBe(false);
});

test("a sliced 3MF is downloadable but does not offer a G-code preview", async () => {
  const { submit, uploadReply } = await open();
  const address = await submit();
  uploadReply.resolve(job(address, sliced("sliced_three_mf")));
  const link = await screen.findByRole("link", { name: "Download" });
  expect(link.getAttribute("download")).toBe("Plate-1.3mf");
  expect(link.getAttribute("href")).toBe(`${jobs}/${address.id}/${address.plate}/download`);
  expect(maybePreview()).toBeNull();
});

test("losing workshop access removes the previous session's result actions", async () => {
  const { page, runtime, submit, uploadReply } = await open();
  const address = await submit();
  uploadReply.resolve(job(address, sliced()));
  expect((await screen.findByRole("link", { name: "Download" })).getAttribute("href")).toBe(
    `${jobs}/${address.id}/${address.plate}/download`,
  );

  runtime.setSession(null);
  await page.updateComplete;
  expect(maybeDownload()).toBeNull();
  expect(maybePreview()).toBeNull();
  expect(screen.queryByRole("button", { name: "Slice" })).toBeNull();
  expect(button("Plate 01 Housing").getAttribute("aria-pressed")).toBe("true");
});

test.each([
  { result: "matching", bytes: toolpath, preview: true },
  { result: "wrong checksum", bytes: toolpath.replace("X12", "X13"), preview: false },
])(
  "a $result download preserves result access and only verified bytes can open a toolpath",
  async ({ bytes, preview }) => {
    const { http, page, submit, uploadReply } = await open();
    fireEvent.click(button("Plate 02 Lid"));
    await page.updateComplete;
    const address = await submit();
    const url = `${jobs}/${address.id}/${address.plate}/download`;
    const file = Promise.withResolvers<{ body: Blob }>();
    http.route(`GET ${url}`, () => file.promise);
    uploadReply.resolve(job(address, sliced()));

    fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
    await page.updateComplete;
    expect(document.activeElement === button("Back to plate")).toBe(true);
    expect(download().getAttribute("href")).toBe(url);
    expect(download().getAttribute("download")).toBe("Plate-2.gcode");
    expect(screen.queryByRole("group", { name: "Layer range" })).toBeNull();

    file.resolve({ body: new Blob([bytes]) });
    await settle();
    if (preview) {
      const layer = screen.getByRole("slider", { name: "Last layer" });
      if (!(layer instanceof HTMLInputElement)) throw new Error("Expected a layer input");
      expect(layer.valueAsNumber).toBe(2);
      expect(layer.max).toBe("2");
    } else {
      expect(screen.queryByRole("region", { name: "Toolpath preview" })).toBeNull();
      expect(screen.getByRole("status").textContent?.trim()).not.toBe("");
    }
    expect(download().getAttribute("href")).toBe(url);
    fireEvent.click(button("Back to plate"));
    await page.updateComplete;
    expect(document.activeElement === button("Preview")).toBe(true);
    expect(button("Plate 02 Lid").getAttribute("aria-pressed")).toBe("true");
    expect(download().getAttribute("href")).toBe(url);
  },
);
