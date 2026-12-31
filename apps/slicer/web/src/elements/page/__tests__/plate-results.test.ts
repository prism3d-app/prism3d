import { afterEach, expect, spyOn, test } from "bun:test";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { ModelReader } from "../../../open/model-reader";
import { serverSliceFor } from "../../../server/open-slice";
import {
  button,
  job,
  jobs,
  offer,
  open,
  readPlan,
  resetServerSlice,
  settle,
  sha256,
  showSettings,
  slice,
  sliced,
  toolpath,
} from "./server-slice-fixture";

if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);
afterEach(resetServerSlice);

type Fixture = Awaited<ReturnType<typeof open>>;
const chooser = () => screen.getByRole("dialog", { name: "Download sliced files" });
const dialog = () => within(chooser());
const select = (name: string) => fireEvent.click(button(name));
const direct = () => screen.getByRole("link", { name: "Download" });
const downloadUrl = ({ id, plate }: { readonly id: string; readonly plate: string }) =>
  `${jobs}/${id}/${plate}/download`;

async function chooseDownload(name: RegExp) {
  select("Download");
  const open = chooser();
  const download = within(open).getByRole("link", { name });
  // The real browser owns the attachment. Observe removal without formatting a live DOM on each retry.
  download.addEventListener("click", (event) => event.preventDefault(), { once: true });
  fireEvent.click(download);
  await waitFor(() => expect(open.isConnected).toBe(false));
}

async function nextSlice({ page, http }: Fixture, state: unknown) {
  const posted = Promise.withResolvers<ReturnType<typeof readPlan>["address"]>();
  http.route(`POST ${jobs}`, ({ body }) => {
    const { address } = readPlan(body);
    posted.resolve(address);
    return job(address, state);
  });
  fireEvent.click(slice());
  await page.updateComplete;
  fireEvent.click(button("Slice on your Prism3D server"));
  const address = await posted.promise;
  await settle();
  return address;
}

function controller({ runtime }: Fixture) {
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("No open model");
  return serverSliceFor(runtime, model);
}

test("local plate changes invalidate only their own downloads, including late server completions", async () => {
  const fixture = await open();
  const model = new ModelReader(fixture.runtime.openWork).current;
  if (!model) throw new Error("No open model");
  const first = await fixture.submit();
  fixture.uploadReply.resolve(job(first, sliced()));
  await screen.findByRole("link", { name: "Download" });
  select("Plate 02 Lid");
  await fixture.page.updateComplete;
  const posted = Promise.withResolvers<ReturnType<typeof readPlan>["address"]>();
  const delayed = Promise.withResolvers<ReturnType<typeof job>>();
  fixture.http.route(`POST ${jobs}`, ({ body }) => {
    posted.resolve(readPlan(body).address);
    return delayed.promise;
  });
  select("Slice");
  await fixture.page.updateComplete;
  select("Slice on your Prism3D server");
  const second = await posted.promise;
  model.plans.select("plate2", { distributionId: "local", key: "first", slots: 1 });
  expect(model.command({ type: "undo" })).toBe(true);
  expect(model.plans.changed("plate2")).toBe(false);
  delayed.resolve(job(second, sliced()));
  await settle();
  expect(controller(fixture).busy).toBe(false);
  expect(controller(fixture).completed()).toMatchObject([{ ...first, editorPlate: "plate1", number: 1 }]);
  select("Plate 01 Housing");
  await fixture.page.updateComplete;
  expect(direct().getAttribute("href")).toBe(downloadUrl(first));
  model.plans.edit("plate1", { materials: [0], layerHeights: [{ z: 3, height: 0.12 }] });
  await fixture.page.updateComplete;
  expect(controller(fixture).completed()).toEqual([]);
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
});

test("reordering the open document keeps the selected download; removing its plate discards it through undo", async () => {
  const fixture = await open();
  const { page } = fixture;
  const model = new ModelReader(fixture.runtime.openWork).current;
  if (!model) throw new Error("No open model");
  const address = await fixture.submit();
  fixture.uploadReply.resolve(job(address, sliced()));
  await screen.findByRole("link", { name: "Download" });
  expect(model.command({ type: "reorder-plate", plate: "plate1", index: 1 })).toBe(true);
  await page.updateComplete;
  expect(button("Plate 02 Housing").getAttribute("aria-pressed")).toBe("true");
  expect(direct().getAttribute("href")).toBe(downloadUrl(address));
  expect(model.command({ type: "rename-plate", plate: "plate1", name: "Case" })).toBe(true);
  await page.updateComplete;
  expect(button("Plate 02 Case").getAttribute("aria-pressed")).toBe("true");
  expect(direct().getAttribute("href")).toBe(downloadUrl(address));

  expect(model.command({ type: "remove-plate", plate: "plate1" })).toBe(true);
  await page.updateComplete;
  expect(button("Plate 01 Lid").getAttribute("aria-pressed")).toBe("true");
  expect(model.command({ type: "undo" })).toBe(true);
  await page.updateComplete;
  select("Plate 02 Case");
  await page.updateComplete;
  expect(controller(fixture).completed("plate1")).toBeUndefined();
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
});

test("attachment changes keep a result, but reopening the document retires its old controller", async () => {
  const fixture = await open();
  const { page, runtime } = fixture;
  const reader = new ModelReader(runtime.openWork);
  const model = reader.current;
  if (!model) throw new Error("No open model");
  const original = controller(fixture);
  const address = await fixture.submit();
  fixture.uploadReply.resolve(job(address, sliced()));
  await screen.findByRole("link", { name: "Download" });
  const handle = original.selectedResult;
  expect(handle).toBeDefined();

  page.remove();
  document.body.append(page);
  await screen.findByRole("link", { name: "Download" });
  expect(controller(fixture)).toBe(original);
  expect(original.selectedResult).toBe(handle);

  const snapshot = model.editableSnapshot();
  if (!snapshot) throw new Error("No editable snapshot");
  const reopened = reader.reopen(snapshot);
  expect(reader.current).toBe(reopened);
  expect(original.completed()).toEqual([]);
  expect(original.selectedResult).toBeUndefined();
  original.attach(() => {});
  expect(original.completed("plate1")).toBeUndefined();
  expect(controller(fixture)).not.toBe(original);
  reader.cancel();
});

test("lock, unlock and their history retain the current slice result and its download", async () => {
  const fixture = await open();
  const model = new ModelReader(fixture.runtime.openWork).current;
  if (!model) throw new Error("No open model");
  const address = await fixture.submit();
  fixture.uploadReply.resolve(job(address, sliced()));
  await screen.findByRole("link", { name: "Download" });
  const result = controller(fixture).selectedResult;
  expect(result).toBeDefined();
  const lock = (locked: boolean) => model.command({ type: "set-plate-lock", plate: "plate1", locked });
  expect(lock(true)).toBe(true);
  expect(lock(false)).toBe(true);
  expect(model.command({ type: "undo" })).toBe(true);
  await fixture.page.updateComplete;
  expect(controller(fixture).selectedResult).toBe(result);
  expect(direct().getAttribute("href")).toBe(downloadUrl(address));
  expect(model.command({ type: "redo" })).toBe(true);
  expect(controller(fixture).selectedResult).toBe(result);
});

test("a background completion belongs only to its own plate and supplies an exact save target", async () => {
  const fixture = await open(undefined, undefined, true);
  const { http, page, submit, uploadReply, uploads } = fixture;
  const address = await submit();
  select("Plate 02 Lid");
  await page.updateComplete;
  expect(slice()).toHaveProperty("disabled", true);
  expect(uploads()).toHaveLength(1);

  const response = job(address, sliced());
  uploadReply.resolve({
    status: 200,
    body: { ...response.body, plates: [{ id: address.plate, state: sliced(), checksum: sha256("exact input") }] },
  });
  await settle();
  expect(controller(fixture).selectedResult).toBeUndefined();
  expect(controller(fixture).completed()).toMatchObject([
    {
      ...address,
      number: 1,
      inputChecksum: sha256("exact input"),
      result: { estimates: { print_seconds: 3_600 }, checksum: sha256(toolpath) },
    },
  ]);
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save to Library…" })).toBeNull();

  select("Plate 01 Housing");
  await page.updateComplete;
  expect(direct().getAttribute("href")).toBe(downloadUrl(address));
  expect(button("Save to Library…") instanceof HTMLButtonElement).toBe(true);
  http.route(`GET ${downloadUrl(address)}`, { body: new Blob([toolpath]) });
  select("Preview");
  expect((await screen.findByRole("slider", { name: "Last layer" })) instanceof HTMLInputElement).toBe(true);
  expect(http.sent("GET", downloadUrl(address))).toHaveLength(1);
  select("Back to plate");
  await page.updateComplete;
  select("Plate 02 Lid");
  await page.updateComplete;
  expect(screen.queryByRole("group", { name: "Layer range" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
});

test.each([{ failed: "stopped" }, "cancelled"])(
  "a later %p on another plate cannot substitute a result",
  async (outcome) => {
    const fixture = await open();
    const plate1 = await fixture.submit();
    fixture.uploadReply.resolve(job(plate1, sliced()));
    await screen.findByRole("link", { name: "Download" });
    select("Plate 02 Lid");
    await fixture.page.updateComplete;
    await nextSlice(fixture, outcome);
    expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
    select("Plate 01 Housing");
    await fixture.page.updateComplete;
    expect(direct().getAttribute("href")).toBe(downloadUrl(plate1));

    await nextSlice(fixture, outcome);
    expect(direct().getAttribute("href")).toBe(downloadUrl(plate1));
  },
);

test("two completed preview summaries stay with their exact result and preserve unknowns and zero", async () => {
  const fixture = await open();
  const { page, http } = fixture;
  const first = await fixture.submit();
  const base = sliced().sliced;
  fixture.uploadReply.resolve(
    job(first, {
      sliced: {
        ...base,
        summary: {
          ...base.summary,
          estimates: {
            print_seconds: 5_040,
            filaments: [
              { total_milligrams: 40_000, support_milligrams: 3_000, purge_milligrams: 1_000 },
              { total_milligrams: 2_000, support_milligrams: null, purge_milligrams: 0 },
            ],
          },
        },
      },
    }),
  );
  await screen.findByRole("link", { name: "Download" });

  select("Plate 02 Lid");
  await page.updateComplete;
  const lidToolpath = `${toolpath}G0 Z0.6\n;TYPE:Inner wall\nG1 X3 E1\n`;
  const lid = sliced("gcode", lidToolpath).sliced;
  const second = await nextSlice(fixture, {
    sliced: {
      ...lid,
      summary: {
        format: "gcode",
        estimates: {
          print_seconds: 0,
          filaments: [{ total_milligrams: null, support_milligrams: 0, purge_milligrams: null }],
        },
        messages: [],
      },
    },
  });
  http.route(`GET ${downloadUrl(first)}`, { body: new Blob([toolpath]) });
  http.route(`GET ${downloadUrl(second)}`, { body: new Blob([lidToolpath]) });

  select("Preview");
  expect((await screen.findByRole("slider", { name: "Last layer" })).getAttribute("max")).toBe("3");
  const result = () => within(screen.getByRole("complementary", { name: "Results" }));
  const estimates = () => within(result().getByRole("region", { name: "Plate estimates" }));
  expect(estimates().getByRole("heading", { name: "Plate 02 · Lid" })).toBeDefined();
  expect(estimates().getByText("0 s")).toBeDefined();
  const lidMaterial = within(estimates().getByRole("list", { name: "Filament use" }));
  expect(lidMaterial.getByText("0 g")).toBeDefined();
  expect(estimates().getAllByText("Unknown")).toHaveLength(3);
  expect(result().queryByRole("list", { name: "Engine messages" })).toBeNull();
  expect(http.sent("GET", downloadUrl(first))).toEqual([]);
  expect(http.sent("GET", downloadUrl(second))).toHaveLength(1);
  select("Back to plate");
  await page.updateComplete;
  select("Plate 01 Housing");
  await page.updateComplete;
  select("Preview");
  expect((await screen.findByRole("slider", { name: "Last layer" })).getAttribute("max")).toBe("2");
  expect(estimates().getByRole("heading", { name: "Plate 01 · Housing" })).toBeDefined();
  expect(estimates().getByText("1 h 24 min")).toBeDefined();
  expect(estimates().getByText("42 g")).toBeDefined();
  expect(estimates().getByText("Mini PLA")).toBeDefined();
  expect(estimates().getByText("Filament 2")).toBeDefined();
  expect(estimates().getByText("3 g")).toBeDefined();
  expect(estimates().getByText("1 g")).toBeDefined();
  const messages = within(result().getByRole("list", { name: "Engine messages" }));
  expect(messages.getByText("fixture warning")).toBeDefined();
  expect(messages.getByText("fixture note")).toBeDefined();
  expect(http.sent("GET", downloadUrl(first))).toHaveLength(1);
  expect(http.sent("GET", downloadUrl(second))).toHaveLength(1);
  // Editing this plate makes its saved estimates and preview unavailable together.
  const model = new ModelReader(fixture.runtime.openWork).current;
  if (!model) throw new Error("No open model");
  model.plans.edit("plate1", { materials: [0], layerHeights: [{ z: 3, height: 0.12 }] });
  await page.updateComplete;
  expect(screen.queryByRole("region", { name: "Plate estimates" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
  expect(controller(fixture).completed()).toMatchObject([{ ...second, number: 2 }]);
});

test("the chooser offers the selected original file or a ZIP of only completed plates in plate order", async () => {
  const fixture = await open(undefined, undefined, false, [
    { number: 1, name: "Housing", items: 0, outside: 0 },
    { number: 2, name: "Lid", items: 0, outside: 0 },
    { number: 3, name: "Foot", items: 0, outside: 0 },
  ]);
  const { page, submit, uploadReply, http, uploads } = fixture;
  select("Plate 02 Lid");
  await page.updateComplete;
  const plate2 = await submit();
  uploadReply.resolve(job(plate2, sliced("bgcode")));
  await screen.findByRole("link", { name: "Download" });

  select("Plate 01 Housing");
  await page.updateComplete;
  const plate1 = await nextSlice(fixture, sliced("sliced_three_mf"));
  const openDownload = button("Download");
  openDownload.click();
  const single = dialog().getByRole("link", { name: /^Download Plate 01 · Housing/ });
  expect(single.getAttribute("href")).toBe(downloadUrl(plate1));
  expect(single.getAttribute("download")).toBe("Plate-1.3mf");
  expect(page.querySelector("[data-download-omitted]")?.getAttribute("data-download-omitted")).toBe("1");
  const archive = dialog().getByRole("link", { name: /^Download all 2 completed plates/ });
  const url = new URL(archive.getAttribute("href") ?? "", "http://localhost");
  expect(url.pathname).toBe("/workshop/api/slicer/results/download");
  expect(url.searchParams.getAll("item")).toEqual([`1:${plate1.id}:${plate1.plate}`, `2:${plate2.id}:${plate2.plate}`]);
  expect(archive.getAttribute("download")).toBe("sliced-plates.zip");
  fireEvent.click(dialog().getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement === openDownload).toBe(true);
  expect(http.sent("GET", url.pathname + url.search)).toEqual([]);
  expect(http.sent("GET", downloadUrl(plate1))).toEqual([]);
  expect(uploads()).toHaveLength(2);

  await chooseDownload(/^Download Plate 01 · Housing/);
  await chooseDownload(/^Download all 2 completed plates/);

  select("Plate 03 Foot");
  await page.updateComplete;
  select("Download");
  expect(page.querySelector("[data-download-unavailable]") !== null).toBe(true);
  expect(dialog().getAllByRole("link")).toHaveLength(1);
});

test("inserting an unsliced plate closes the download chooser without discarding completed results", async () => {
  const fixture = await open();
  const { page, runtime, submit, uploadReply } = fixture;
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("No open model");
  const first = await submit();
  uploadReply.resolve(job(first, sliced()));
  await screen.findByRole("link", { name: "Download" });
  select("Plate 02 Lid");
  await page.updateComplete;
  const second = await nextSlice(fixture, sliced());

  select("Download");
  const before = chooser();
  expect(before.querySelector("[data-download-omitted]")).toBeNull();
  expect(model.command({ type: "insert-plate", index: 2 })).toBe(true);
  await page.updateComplete;
  expect(before.isConnected).toBe(false);

  select("Download");
  const after = chooser();
  expect(after.querySelector("[data-download-omitted]")?.getAttribute("data-download-omitted")).toBe("1");
  const current = within(after).getByRole("link", { name: /^Download Plate 02 · Lid/ });
  expect(current.getAttribute("href")).toBe(downloadUrl(second));
  expect(model.plans.edit("plate3", { materials: [0], layerHeights: [{ z: 3, height: 0.12 }] })).toBe(true);
  await page.updateComplete;
  expect(chooser()).toBe(after);
});

test("save uses current row labels and closes if a result in its scope is removed", async () => {
  const fixture = await open(undefined, undefined, true);
  const { page, runtime, submit, uploadReply } = fixture;
  const model = new ModelReader(runtime.openWork).current;
  if (!model) throw new Error("No open model");
  uploadReply.resolve(job(await submit(), sliced()));
  await screen.findByRole("link", { name: "Download" });
  select("Plate 02 Lid");
  await page.updateComplete;
  const second = await nextSlice(fixture, sliced());
  expect(model.command({ type: "reorder-plate", plate: "plate2", index: 0 })).toBe(true);
  await page.updateComplete;

  select("Save to Library…");
  const dialog = screen.getByRole("dialog", { name: "Save to Library" });
  expect(within(dialog).getByRole("button", { name: "Save Plate 01" }).isConnected).toBe(true);
  expect(model.command({ type: "remove-plate", plate: "plate1" })).toBe(true);
  await page.updateComplete;
  expect(dialog.isConnected).toBe(false);
  expect(direct().getAttribute("href")).toBe(downloadUrl(second));
});

test("a different plate completing or being edited refreshes totals without replacing the open preview", async () => {
  const fixture = await open();
  const { page, http } = fixture;
  const first = await fixture.submit();
  fixture.uploadReply.resolve(job(first, sliced()));
  await screen.findByRole("link", { name: "Download" });
  const totals = () => within(screen.getByRole("region", { name: "All sliced plates" }));
  expect(totals().getByText("1 of 2 plates sliced")).toBeDefined();
  const view = new ViewportView();
  const place = spyOn(fixture.runtime, "place").mockResolvedValue(view);

  select("Plate 02 Lid");
  await page.updateComplete;
  const posted = Promise.withResolvers<ReturnType<typeof readPlan>["address"]>();
  const pending = Promise.withResolvers<ReturnType<typeof job>>();
  http.route(`POST ${jobs}`, ({ body }) => {
    posted.resolve(readPlan(body).address);
    return pending.promise;
  });
  select("Slice");
  await page.updateComplete;
  select("Slice on your Prism3D server");
  const second = await posted.promise;

  select("Plate 01 Housing");
  await page.updateComplete;
  http.route(`GET ${downloadUrl(first)}`, { body: new Blob([toolpath]) });
  select("Preview");
  const layer = await screen.findByRole("slider", { name: "Last layer" });
  const outer = screen.getByRole("checkbox", { name: "Outer wall" });
  await waitFor(() => expect(view.isConnected).toBe(true));
  const camera = view.camera;
  const placements = place.mock.calls.length;
  select("Plates");
  fireEvent.input(layer, { target: { value: "1" } });
  fireEvent.click(outer);
  await page.updateComplete;
  expect(totals().getByText("1 of 2 plates sliced")).toBeDefined();

  const lid = sliced().sliced;
  pending.resolve(
    job(second, {
      sliced: {
        ...lid,
        summary: {
          ...lid.summary,
          estimates: {
            print_seconds: 0,
            filaments: [{ total_milligrams: 4_500, support_milligrams: 0, purge_milligrams: 0 }],
          },
        },
      },
    }),
  );
  await screen.findByText("2 of 2 plates sliced");
  expect(totals().getByText("1 h")).toBeDefined();
  expect(totals().getByText("17 g")).toBeDefined();
  expect(totals().getAllByText("Unknown")).toHaveLength(2);
  expect(totals().getByText("0 s · 4.5 g")).toBeDefined();
  expect(outer).toHaveProperty("checked", false);
  expect(layer).toHaveProperty("value", "1");
  expect(view.camera).toBe(camera);

  select("Hide plates");
  await page.updateComplete;
  expect(screen.queryByRole("region", { name: "All sliced plates" })).toBeNull();
  select("Plates");
  await page.updateComplete;
  const model = new ModelReader(fixture.runtime.openWork).current;
  if (!model) throw new Error("No open model");
  model.plans.edit("plate2", { materials: [0], layerHeights: [{ z: 3, height: 0.12 }] });
  await screen.findByText("1 of 2 plates sliced");
  expect(totals().queryByText("Plate 02 · Lid")).toBeNull();
  expect(screen.getByRole("slider", { name: "Last layer" })).toBe(layer);
  select("Results");
  await page.updateComplete;
  expect(screen.getByRole("checkbox", { name: "Outer wall" })).toHaveProperty("checked", false);
  expect(view.camera).toBe(camera);
  expect(place).toHaveBeenCalledTimes(placements);
  expect(http.sent("GET", downloadUrl(second))).toEqual([]);
});

test("a different profile removes only current eligibility; returning to the exact profile restores it", async () => {
  const changed = { ...offer, version: "fixture+two" };
  const fixture = await open([offer, changed], undefined, true);
  const { page } = fixture;
  showSettings();
  await page.updateComplete;
  const profiles = screen.getByRole("combobox", { name: "Slicer" });
  fireEvent.change(profiles, { target: { value: "0" } });
  await page.updateComplete;
  const address = await fixture.submit();
  fixture.uploadReply.resolve(job(address, sliced()));
  await screen.findByRole("link", { name: "Download" });

  fireEvent.change(profiles, { target: { value: "1" } });
  await page.updateComplete;
  expect(controller(fixture).completed()).toEqual([]);
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save to Library…" })).toBeNull();
  expect(page.querySelector("[data-result-status]")?.getAttribute("data-result-status")).toBe("stale");
  fireEvent.change(profiles, { target: { value: "0" } });
  await page.updateComplete;
  expect(direct().getAttribute("href")).toBe(downloadUrl(address));
});

test("a past server deadline removes the exact result from preview, save and download", async () => {
  const fixture = await open(undefined, undefined, true);
  const address = await fixture.submit();
  const { body } = job(address, sliced());
  fixture.uploadReply.resolve({ status: 200, body: { ...body, expires: "2000-01-01T00:00:00Z" } });
  await waitFor(() => expect(fixture.page.querySelector("[data-result-status=expired]") !== null).toBe(true));
  expect(controller(fixture).completed()).toEqual([]);
  expect(screen.queryByRole("button", { name: "Preview" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Save to Library…" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Download" })).toBeNull();
});

test("an open download choice closes when another included result expires", async () => {
  let now = Date.now();
  const time = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const fixture = await open();
    const deadline = now + 80;
    const first = await fixture.submit();
    const { body } = job(first, sliced());
    fixture.uploadReply.resolve({ status: 200, body: { ...body, expires: new Date(deadline).toISOString() } });
    await screen.findByRole("link", { name: "Download" });
    select("Plate 02 Lid");
    await fixture.page.updateComplete;
    const second = await nextSlice(fixture, sliced());
    select("Download");
    const firstChooser = chooser();
    const cancelled = new Event("cancel", { cancelable: true });
    fireEvent(firstChooser, cancelled);
    expect(cancelled.defaultPrevented).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    select("Download");
    const pendingDownload = chooser();
    expect(controller(fixture).completed()).toHaveLength(2);
    now = deadline;
    await waitFor(() => expect(pendingDownload.isConnected).toBe(false));
    expect(direct().getAttribute("href")).toBe(downloadUrl(second));
    expect(controller(fixture).completed()).toHaveLength(1);
  } finally {
    time.mockRestore();
  }
});

test("a set beyond the streaming ZIP entry cap offers exact individual downloads", async () => {
  const plates = Array.from({ length: 17 }, (_, index) => ({ number: index + 1, name: null, items: 0, outside: 0 }));
  const fixture = await open(undefined, undefined, false, plates);
  const first = await fixture.submit();
  fixture.uploadReply.resolve(job(first, sliced()));
  await screen.findByRole("link", { name: "Download" });
  for (let number = 2; number <= plates.length; number++) {
    select(`Plate ${String(number).padStart(2, "0")}`);
    await fixture.page.updateComplete;
    await nextSlice(fixture, sliced());
  }
  select("Download");
  expect(fixture.page.querySelector("[data-download-limit]")?.getAttribute("data-download-limit")).toBe("16");
  expect(dialog().queryByRole("link", { name: /download all/i })).toBeNull();
  expect(dialog().getAllByRole("link")).toHaveLength(17);
  expect(
    dialog()
      .getByRole("link", { name: /^Download Plate 01 / })
      .getAttribute("href"),
  ).toBe(downloadUrl(first));
});
