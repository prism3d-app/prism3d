import { afterEach, expect, spyOn, test } from "bun:test";
import { Blob as NativeBlob } from "node:buffer";
import { writeArchive } from "@prism3d/shared/archive";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { LitElement, render } from "lit";
import { libraryEditing } from "../../../open/library-editing";
import { currentLibraryRevision } from "../../../open/library-save";
import { OpenModel } from "../../../open/open-model";
import { libraryReadOnly } from "../library-read-only";
import { LibraryRevisionDialog } from "../save-library-dialog";

const from: SavedRevision = {
  projectId: "project",
  projectTitle: "Fixtures",
  fileId: "file",
  revisionId: "older",
  revision: 2,
  fileName: "Bracket.3mf",
};
const saved = { ...from, revision: 3, revisionId: "saved" };
const button = "Save revision";
const title = "Save a new revision?";

class SaveForm extends LitElement {
  declare from: SavedRevision;
  declare lockSession: string;
  declare give: () => Promise<Blob | undefined>;
  readonly handed = Promise.withResolvers<Blob | undefined>();

  async save() {
    this.handed.resolve(await this.give());
  }

  cancel() {
    this.dispatchEvent(new Event("projects-save-cancel"));
  }

  complete(file: Blob, revision = saved) {
    this.dispatchEvent(new CustomEvent("projects-file-saved", { detail: { ...revision, file } }));
  }
}

customElements.define("slicer-test-save-form", SaveForm);

async function source(sidecar?: string) {
  const text = new TextEncoder();
  const model = `<model xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" unit="millimeter">
    <resources><object id="1" type="model"><mesh><vertices>
      <vertex x="0" y="0" z="0"/><vertex x="4" y="0" z="0"/><vertex x="0" y="5" z="0"/>
    </vertices><triangles><triangle v1="0" v2="1" v3="2"/></triangles></mesh></object></resources>
    <build><item objectid="1"/></build></model>`;
  const entries = new Map([
    [
      "[Content_Types].xml",
      text.encode(`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`),
    ],
    [
      "_rels/.rels",
      text.encode(`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
      <Relationship Id="model" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"
        Target="/3D/3dmodel.model"/></Relationships>`),
    ],
    ["3D/3dmodel.model", text.encode(model)],
  ]);
  if (sidecar) entries.set(sidecar, text.encode("G1 X3"));
  return new NativeBlob([await (await writeArchive(entries)).arrayBuffer()]);
}

interface Options {
  readonly sidecar?: string;
  readonly lease?: () => Promise<Response>;
  readonly place?: () => Promise<HTMLElement>;
  readonly device?: boolean;
  readonly locked?: boolean;
  readonly derived?: boolean;
}

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

async function setup(options: Options = {}) {
  const host = document.createElement("div");
  const toolbar = document.createElement("header");
  host.append(toolbar);
  document.body.append(host);
  const dialog = new LibraryRevisionDialog(host);
  const form = new SaveForm();
  const file = options.derived
    ? new NativeBlob([
        "solid Bracket\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 4 0 0\nvertex 0 5 0\nendloop\nendfacet\nendsolid Bracket",
      ])
    : await source(options.sidecar);
  const chosen = options.derived ? { ...from, fileName: "Bracket.stl" } : from;
  const locks: string[] = [];
  const runtime = new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: options.place ?? (async () => form),
    fetch: async (_url, { method }) => {
      if (method === "PUT") {
        locks.push(method);
        if (locks.length === 1) return new Response(null, { status: options.locked ? 409 : 204 });
        return options.lease?.() ?? new Response(null, { status: 204 });
      }
      if (method === "DELETE") {
        locks.push(method);
        return new Response(null, { status: 204 });
      }
      // Use a native Blob so Bun's real model worker can clone it.
      return Object.assign(new Response(), { blob: async () => file });
    },
  });
  runtime.setSession({ epoch: 1, access: { role: "user", profile: "fixture", version: 1, printer_ids: null } });
  const model = new OpenModel(
    chosen.fileName,
    options.device ? file : { runtime, session: runtime.session, saved: chosen },
  );
  cleanup.push(() => {
    dialog.close();
    model.close();
    host.remove();
  });
  const show = () => render(dialog.action(runtime, model), toolbar);
  model.subscribe(show);
  expect(await model.opened).toMatchObject({ status: "ready" });
  show();
  const action = () => {
    model.command({ type: "insert-plate", index: 0 });
    const opener = within(toolbar).getByRole("button", { name: button });
    fireEvent.click(opener);
    return opener;
  };
  const review = () => screen.getByRole("dialog", { name: title });
  const confirm = async () => {
    const current = review();
    fireEvent.click(await within(current).findByRole("button", { name: button }));
    return current;
  };
  return { model, form, dialog, runtime, toolbar, locks, action, review, confirm };
}

test("approval hands the reviewed copy and file lease to Projects, then checkpoints its receipt", async () => {
  const { model, form, runtime, toolbar, locks, action, review, confirm } = await setup({
    sidecar: "Metadata/plate_1.gcode",
  });
  expect(within(toolbar).getByRole("button", { name: button })).toHaveProperty("disabled", true);
  action();
  await within(review()).findByText(/Previously sliced toolpath/);
  expect(locks).toEqual(["PUT"]);
  await confirm();
  const bytes = await form.handed.promise;
  if (!bytes) throw new Error("The published form received no reviewed data");
  expect(form.from).toEqual(from);
  expect(form.lockSession).toEqual(expect.any(String));
  expect(locks).toEqual(["PUT", "PUT"]);
  form.complete(bytes);
  expect(locks).toEqual(["PUT", "PUT"]);
  expect(screen.queryByRole("dialog", { name: title })).toBeNull();
  expect(currentLibraryRevision(model, runtime)).toEqual(saved);
  expect(model.history.discard).toBe(false);
  expect(within(toolbar).getByRole("status").textContent?.trim()).toBe("Saved to Library");
});

test("a device 3MF cannot accidentally start the revision form", async () => {
  const { model, toolbar, locks, form, runtime } = await setup({ device: true });
  expect(within(toolbar).queryByRole("button", { name: button })).toBeNull();
  fireEvent.click(within(toolbar).getByRole("button", { name: "Save 3MF…" }));
  await waitFor(() => expect(form.isConnected).toBe(true));
  const copy = await form.give();
  if (!copy) throw new Error("Missing whole device copy");
  expect(model.library).toBeUndefined();
  expect(locks).toEqual([]);
  const first = { ...saved, projectId: "new-project", fileId: "device-copy", revision: 1 };
  form.complete(copy, first);
  expect(currentLibraryRevision(model, runtime)).toEqual(first);
  expect(within(toolbar).getByRole("button", { name: button })).toHaveProperty("disabled", true);
});

test("an approved STL conversion configures a new-file publication pinned to the source", async () => {
  const { model, toolbar, locks, form, runtime } = await setup({ derived: true });
  fireEvent.click(within(toolbar).getByRole("button", { name: "Save 3MF…" }));
  const review = screen.getByRole("dialog");
  fireEvent.click(await within(review).findByRole("button", { name: "Save as 3MF" }));
  const copy = await form.handed.promise;
  if (!copy) throw new Error("Missing converted copy");
  expect(form).toHaveProperty("derivedFrom", { ...from, fileName: "Bracket.stl" });
  const converted = { ...saved, fileId: "new-3mf", revision: 1 };
  form.complete(copy, converted);
  expect(locks).toEqual(["PUT", "PUT"]);
  expect(currentLibraryRevision(model, runtime)).toEqual(converted);
});

test("unrecognized content has no confirm button and Cancel returns focus", async () => {
  const { action, review, locks } = await setup({ sidecar: "Metadata/opaque.bin" });
  const opener = action();
  const current = review();
  await within(current).findByText(/opaque\.bin/);
  expect(within(current).queryByRole("button", { name: button })).toBeNull();
  fireEvent(current, new Event("cancel", { cancelable: true }));
  expect(current.isConnected).toBe(false);
  expect(document.activeElement).toBe(opener);
  expect(locks).toEqual(["PUT"]);
});

test("a blocked lease or unavailable Projects form keeps the draft and exits without upload", async () => {
  for (const options of [
    { lease: async () => new Response(null, { status: 409 }) },
    {
      place: async () => {
        throw new Error("Element failed to load");
      },
    },
  ]) {
    const { model, action, confirm } = await setup(options);
    action();
    const current = await confirm();
    fireEvent.click(await within(current).findByRole("button", { name: "Keep editing" }));
    expect(model.history.discard).toBe(true);
    expect(current.isConnected).toBe(false);
  }
});

test("cancel on the published form keeps the edit lease without accepting a receipt", async () => {
  const { model, action, confirm, locks, form } = await setup();
  action();
  const current = await confirm();
  await form.handed.promise;
  fireEvent(current, new Event("cancel", { cancelable: true }));
  expect(locks).toEqual(["PUT", "PUT"]);
  expect(model.history.discard).toBe(true);
});

test("leaving review during lease renewal never hands bytes to Projects", async () => {
  const lease = Promise.withResolvers<Response>();
  const { action, confirm, dialog, locks, form } = await setup({ lease: () => lease.promise });
  action();
  const current = await confirm();
  await waitFor(() => expect(locks).toEqual(["PUT", "PUT"]));
  fireEvent(current, new Event("cancel", { cancelable: true }));
  expect(current.isConnected).toBe(true);
  dialog.close();
  lease.resolve(new Response(null, { status: 204 }));
  expect(form.isConnected).toBe(false);
});

test("opening an already held file allows inspection and blocks edits until explicitly retried", async () => {
  const { model, toolbar, runtime } = await setup({ locked: true });
  const banner = document.createElement("div");
  toolbar.after(banner);
  const show = () => render(libraryReadOnly(runtime, model), banner);
  model.subscribe(show);
  show();
  expect(within(banner).getByRole("status")).toBeTruthy();
  expect(within(banner).getByRole("link", { name: "Download revision" }).getAttribute("href")).toBe(
    "/api/projects/library/project/revisions/older/original",
  );
  expect(model.plates).toHaveLength(1);
  expect(model.command({ type: "insert-plate", index: 0 })).toBe(false);
  expect(within(toolbar).getByRole("button", { name: button })).toHaveProperty("disabled", true);
  fireEvent.click(within(banner).getByRole("button", { name: "Try editing" }));
  await waitFor(() => expect(within(banner).queryByRole("status")).toBeNull());
  expect(model.command({ type: "insert-plate", index: 0 })).toBe(true);
});

test("a re-opened review uses the same Projects form, so it can resolve a lost upload receipt", async () => {
  const form = new SaveForm();
  let placements = 0;
  const { action, confirm } = await setup({
    place: async () => {
      placements++;
      return form;
    },
  });
  action();
  const first = await confirm();
  await form.handed.promise;
  fireEvent(first, new Event("cancel", { cancelable: true }));
  action();
  await confirm();
  await waitFor(() => expect(form.isConnected).toBe(true));
  expect(placements).toBe(1);
});

test("confirmed removals cannot be applied after the edits change behind the review", async () => {
  const { model, locks, action, review, confirm } = await setup({ sidecar: "Metadata/plate_1.gcode" });
  action();
  await within(review()).findByText(/Previously sliced toolpath/);
  model.command({ type: "rename-plate", plate: "plate1", name: "A newer edit" });
  const current = await confirm();
  await within(current).findByRole("alert");
  expect(locks).toEqual(["PUT"]);
  expect(model.history.discard).toBe(true);
});

test("editing activity renews a live lease, and a returning cached page reacquires it", async () => {
  const { model, locks } = await setup();
  const now = spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
  const unload = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
  try {
    model.command({ type: "insert-plate", index: 0 });
    await waitFor(() => expect(locks).toEqual(["PUT", "PUT"]));
    await libraryEditing(model)?.confirm();
    globalThis.dispatchEvent(new Event("pagehide"));
    expect(unload).toHaveBeenCalled();
    const returned = Object.assign(new Event("pageshow"), { persisted: true });
    globalThis.dispatchEvent(returned);
    await waitFor(() => expect(locks).toEqual(["PUT", "PUT", "PUT"]));
  } finally {
    now.mockRestore();
    unload.mockRestore();
  }
});
