import { afterEach, expect, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { sliceName } from "../../../server/save";
import { job, jobs, offer, open, resetServerSlice, sliced, toolpath } from "./server-slice-fixture";

afterEach(resetServerSlice);

const source: SavedRevision = {
  projectId: "ecc230b8-6916-4c52-9db2-f36cd36dc44a",
  projectTitle: "Workshop fixture",
  fileId: "a235a295-f1fe-42a0-9abf-bfe7ca47d249",
  revisionId: "41481a1d-f311-4f5c-a3d7-9cf4a8e46038",
  revision: 7,
  fileName: "Fixture.3mf",
};
const revision = "40e10851-8ccb-48ce-98b5-b939495081b4";
const saveAction = "Save sliced file";
const url = "/workshop/api/slicer/results/save";

function savedResult({ id, plate }: { id: string; plate: string }) {
  return {
    project_id: source.projectId,
    source_revision_id: source.revisionId,
    revisions: [{ job: id, plate, revision_id: revision }],
  };
}

async function result(saved?: SavedRevision) {
  const ui = await open([offer], saved);
  const address = await ui.submit();
  const base = `${jobs}/${address.id}/${address.plate}`;
  ui.http.route(`GET ${base}/download`, { body: new Blob([toolpath]) });
  if (saved) {
    ui.http.route(
      `GET /workshop/api/projects/library/${saved.projectId}/revisions/${saved.revisionId}/server-slice-history`,
      {
        body: { previous: [] },
      },
    );
  }
  ui.uploadReply.resolve(job(address, sliced()));
  fireEvent.click(await screen.findByRole("button", { name: "Preview" }));
  await screen.findByRole("slider", { name: "Layer" });
  return { ...ui, url, address, receipt: savedResult(address) };
}

async function confirmDialog() {
  fireEvent.click(await screen.findByRole("button", { name: saveAction }));
  return screen.findByRole("dialog", { name: saveAction });
}

test("only a result from Library offers the source-project save", async () => {
  const { http } = await result();
  expect(screen.queryByRole("button", { name: saveAction })).toBeNull();
  expect(screen.getByRole("link", { name: "Download" }).getAttribute("download")).toBe("Plate-1.gcode");
  expect(http.sent("POST", jobs)).toHaveLength(1);
});

test("opening or dismissing the confirmation does not save a result and returns focus", async () => {
  const { http, url } = await result(source);
  let dialog = await confirmDialog();
  await waitFor(() =>
    expect(within(dialog).getByRole("button", { name: "Save revision" }).hasAttribute("autofocus")).toBe(true),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(dialog.isConnected).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole("button", { name: saveAction }));
  dialog = await confirmDialog();
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(dialog.isConnected).toBe(false);
  expect(http.sent("POST", url)).toEqual([]);
});

test("confirmation saves the checked result once and links directly to its exact new Library revision", async () => {
  const { http, url, address, receipt } = await result(source);
  const reply = Promise.withResolvers<{ body: typeof receipt }>();
  http.route(`POST ${url}`, () => reply.promise);
  const dialog = await confirmDialog();
  const confirm = await waitFor(() => {
    const button = within(dialog).getByRole("button", { name: "Save revision" });
    if (button.hasAttribute("disabled")) throw new Error("Checking saved history");
    return button;
  });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(http.sent("POST", url)).toHaveLength(1));
  expect(http.sent("POST", url)[0]?.body).toEqual({
    destination: source.projectId,
    items: [{ job: address.id, plate: address.plate, number: 1, name: "Fixture · Plate 01" }],
    save_id: expect.any(String),
  });
  expect(within(dialog).getByRole("button", { name: "Saving…" }).hasAttribute("disabled")).toBe(true);
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(dialog.isConnected).toBe(true);
  reply.resolve({ body: receipt });
  const link = await within(dialog).findByRole("link", { name: "Open in Library" });
  expect(link.getAttribute("href")).toBe(`/workspace/library/projects/${source.projectId}#revision-${revision}`);
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  expect(dialog.isConnected).toBe(false);
  const reopened = await confirmDialog();
  expect(within(reopened).getByRole("link", { name: "Open in Library" }).getAttribute("href")).toBe(
    link.getAttribute("href"),
  );
  expect(http.sent("POST", url)).toHaveLength(1);
});

test.each([
  { response: { status: 503, body: { code: "dependency" } }, error: "dependency" },
  { response: { status: 503, body: {} }, error: "http_503" },
  { response: { body: "unverified-receipt" }, error: "lost_reply" },
  { response: () => Promise.reject(new Error("Connection lost")), error: "lost_reply" },
])("a $error save can retry exactly the same intent without removing Download", async ({ response, error }) => {
  const { http, url, receipt } = await result(source);
  http.route(`POST ${url}`, response);
  const dialog = await confirmDialog();
  fireEvent.click(await within(dialog).findByRole("button", { name: "Save revision" }));
  expect((await within(dialog).findByRole("alert")).getAttribute("data-error")).toBe(error);
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("link", { name: "Download" }).getAttribute("download")).toBe("Plate-1.gcode");

  http.route(`POST ${url}`, { body: receipt });
  const reopened = await confirmDialog();
  fireEvent.click(within(reopened).getByRole("button", { name: "Try again" }));
  await within(reopened).findByRole("link", { name: "Open in Library" });
  const attempts = http.sent("POST", url);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.body).toEqual(attempts[1]?.body);
});

test("a session change closes a pending save dialog without exposing a late Library receipt", async () => {
  const { http, url, runtime, receipt } = await result(source);
  const reply = Promise.withResolvers<{ body: typeof receipt }>();
  http.route(`POST ${url}`, () => reply.promise);
  const dialog = await confirmDialog();
  fireEvent.click(await within(dialog).findByRole("button", { name: "Save revision" }));
  await waitFor(() => expect(http.sent("POST", url)).toHaveLength(1));
  runtime.setSession(null);
  reply.resolve({ body: receipt });
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  expect(screen.queryByRole("link", { name: "Open in Library" })).toBeNull();
});

test("the result name leaves room for its format without splitting UTF-8 characters", () => {
  const stem = sliceName(`${"🧩".repeat(60)}.3mf`, 4);
  expect(stem).toBe(`${"🧩".repeat(59)} · Plate 04`);
  expect(new TextEncoder().encode(`${stem}.bgcode`).byteLength).toBeLessThanOrEqual(255);
});
