import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { readThreeMf } from "@prism3d/shared/three-mf";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { html, LitElement } from "lit";
import { OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { rememberFormat } from "../../../export/preference";
import { revision } from "../../../open/__tests__/library";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { element } from "../editor";
import { CadExport } from "../export";
import type { ExportSource } from "../export-source";

customElements.get("viewport-view") ?? customElements.define("viewport-view", ViewportView);
customElements.get("cad-editor") ?? customElements.define("cad-editor", element);

const slow = { timeout: 15_000 };
const plate = {
  ...EMPTY_DESIGN,
  steps: [sketched("s_base", "0 mm", "40 mm"), raised("s_plate", "s_base", "10 mm")],
  bodies: [{ id: "s_plate/1", name: "Plate" }],
};
const start = () => new LocalWorker({ types, start: async () => new OtherEngine() });
const built = (design: OpenDesign) =>
  waitFor(() => expect(design.shown).toMatchObject({ isBuilding: false, view: { bodies: ["s_plate/1"] } }));

/** What the browser was given to download. */
const taken: { name: string; file: Blob }[] = [];
let given: Blob | undefined;
const take = (event: Event) => {
  if (!(event.target instanceof HTMLAnchorElement) || !given) return;
  event.preventDefault();
  taken.push({ name: event.target.download, file: given });
};

beforeEach(() => {
  freshStorage();
  localStorage.clear();
  taken.length = 0;
  spyOn(URL, "createObjectURL").mockImplementation((file) => {
    given = file as Blob;
    return "blob:export";
  });
  spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
  document.addEventListener("click", take);
});

afterEach(() => {
  document.removeEventListener("click", take);
  document.body.replaceChildren();
  mock.restore();
});

function controls(root: HTMLElement) {
  const page = within(root);
  const button = (name: string) => page.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await (root as LitElement).updateComplete;
  };
  const exporting = async () => {
    await press("More");
    fireEvent.click(page.getByRole("menuitem", { name: /^Export…/, hidden: true }));
    await (root as LitElement).updateComplete;
  };
  const dialog = () => root.querySelector<HTMLDialogElement>(".cad-editor-export");
  const ready = () => waitFor(() => expect(button("Download")).toHaveProperty("disabled", false));
  const box = (name: string) => page.getByRole<HTMLInputElement>("checkbox", { name, hidden: true });
  return { page, button, press, exporting, dialog, ready, box };
}

async function edit() {
  const view = new ViewportView();
  const runtime = new BrowserRuntime({ installed: [{ id: "host", apiBase: "/api/" }], placeElement: async () => view });
  const design = new OpenDesign("Case", plate, {}, start);
  const editor = Object.assign(new element(), { design, runtime });
  document.body.append(editor);
  await built(design);
  await editor.updateComplete;
  return { design, editor, ...controls(editor) };
}

test(
  "More leads to Export, which starts on 3MF with every body and downloads the file under the design's name",
  async () => {
    const { editor, page, button, press, exporting, dialog, ready, box } = await edit();
    await press("More");
    const item = page.getByRole("menuitem", { name: /^Export…/, hidden: true });
    expect(within(item).getByText("3MF, STL or STEP")).toBeTruthy();
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "Escape" });
    await editor.updateComplete;
    expect(page.queryByRole("menuitem", { hidden: true })).toBeNull();
    expect(document.activeElement).toBe(button("More"));

    await exporting();
    expect(dialog()?.open).toBe(true);
    expect(page.getByRole("heading", { name: "Export design", hidden: true })).toBeTruthy();
    expect(page.getByText("Case.cad · Only in this browser")).toBeTruthy();
    expect(page.getByText("Save the design to a project before exporting to Library.")).toBeTruthy();
    expect(button("3MF").getAttribute("aria-pressed")).toBe("true");
    expect([box("All bodies").checked, box("Plate").checked]).toEqual([true, true]);
    expect(page.getByLabelText("Units")).toBeTruthy();
    expect(page.getByLabelText("Mesh detail")).toBeTruthy();
    await ready();
    await press("Download");
    expect(dialog()).toBeNull();
    expect(taken.map(({ name }) => name)).toEqual(["Case.3mf"]);
    const read = await readThreeMf(taken[0]?.file ?? new Blob());
    expect(read.status === "ready" && read.items.flatMap(({ parts }) => parts.map(({ name }) => name))).toEqual([
      "Plate",
    ]);
  },
  slow,
);

test(
  "STEP has no mesh choices, is where the next export starts once it was downloaded, and needs a body",
  async () => {
    const { page, button, press, exporting, dialog, ready, box } = await edit();
    await exporting();
    await press("STEP");
    expect(page.queryByLabelText("Units")).toBeNull();
    expect(page.queryByLabelText("Mesh detail")).toBeNull();
    fireEvent.click(box("All bodies"));
    await waitFor(() => expect(box("Plate").checked).toBe(false));
    expect(button("Download")).toHaveProperty("disabled", true);
    fireEvent.click(box("Plate"));
    await waitFor(() => expect(box("All bodies").checked).toBe(true));
    await ready();
    await press("Cancel");
    expect(dialog()).toBeNull();

    // Only a download counts as using a format.
    await exporting();
    expect(button("3MF").getAttribute("aria-pressed")).toBe("true");
    await press("STEP");
    await ready();
    await press("Download");
    expect(taken.map(({ name }) => name)).toEqual(["Case.step"]);
    expect((await taken[0]?.file.text())?.startsWith("ISO-10303-21;")).toBe(true);
    await exporting();
    expect(button("STEP").getAttribute("aria-pressed")).toBe("true");
  },
  slow,
);

test(
  "a mesh that does not close is named before the file is taken, and a file that cannot be made is not offered",
  async () => {
    const { design, page, button, exporting, ready } = await edit();
    const file = new Blob(["mesh"]);
    const exported = spyOn(design, "export").mockResolvedValueOnce({ file, open: ["s_plate/1"] });
    await exporting();
    await ready();
    expect(page.getByText("The Plate mesh isn’t watertight.")).toBeTruthy();
    expect(page.getByText("The exported file may have gaps in its surface.")).toBeTruthy();
    exported.mockResolvedValueOnce(undefined);
    fireEvent.change(page.getByLabelText("Units"), { target: { selectedIndex: 1 } });
    await page.findByText("The file could not be made. Close this and try again.");
    expect(button("Download")).toHaveProperty("disabled", true);
    expect(exported.mock.calls.map(([request]) => request.file)).toEqual([
      { format: "3mf", unit: "mm", detail: "fine" },
      { format: "3mf", unit: "in", detail: "fine" },
    ]);
  },
  slow,
);

/** Only the menu and the dialog, with a stand-in for opening the revision in Library. */
class Host extends LitElement {
  design: OpenDesign | undefined;
  runtime = new BrowserRuntime({ installed: [] });
  opening = Promise.withResolvers<ExportSource | undefined>();
  readonly export = new CadExport(this, () => this.opening.promise);

  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return html`${this.export.tool()}${this.export.render()}`;
  }
}
customElements.define("cad-export-host", Host);

async function changedSince() {
  const design = new OpenDesign("Sensor case", plate, { saved: revision }, start);
  await built(design);
  expect(await design.run({ type: "body.rename", body: "s_plate/1", name: "Changed plate" })).toMatchObject({
    ok: true,
  });
  await waitFor(() => expect(design.isSaved).toBe(false));
  const host = Object.assign(new Host(), { design });
  document.body.append(host);
  await host.updateComplete;
  return { design, host, ...controls(host) };
}

test(
  "a design with changes since its revision exports that revision, as Library has it",
  async () => {
    const { design, host, page, press, exporting, ready, box } = await changedSince();
    const copy = new OpenDesign("Sensor case", plate, {}, start);
    await built(copy);
    const close = mock(() => copy.close());
    const fromOpen = spyOn(design, "export");
    const fromCopy = spyOn(copy, "export");
    await exporting();
    expect(page.getByText("Sensor case.cad · Last saved result · Revision 3")).toBeTruthy();
    expect(page.getByText("Opening revision 3…")).toBeTruthy();
    expect(page.queryByRole("checkbox", { hidden: true })).toBeNull();
    const bodies = [{ id: "s_plate/1", name: "Plate" }];
    host.opening.resolve({ design: copy, seen: 1, bodies, isMesh: false, revision, close });
    await ready();
    expect(box("Plate").checked).toBe(true);
    expect(page.queryByText("Opening revision 3…")).toBeNull();
    expect(fromCopy).toHaveBeenCalledTimes(1);
    expect(fromOpen).not.toHaveBeenCalled();
    await press("Download");
    expect(taken.map(({ name }) => name)).toEqual(["Sensor case.3mf"]);
    expect(close).toHaveBeenCalledTimes(1);
  },
  slow,
);

test(
  "a revision that cannot be opened says so, and one that arrives after Cancel is let go of",
  async () => {
    const { host, page, button, press, exporting, dialog } = await changedSince();
    await exporting();
    host.opening.resolve(undefined);
    await page.findByText("Revision 3 could not be opened. Try again later.");
    expect(button("Download")).toHaveProperty("disabled", true);
    await press("Cancel");

    host.opening = Promise.withResolvers();
    await exporting();
    await press("Cancel");
    const close = mock(() => undefined);
    host.opening.resolve({ design: host.design as OpenDesign, seen: 1, bodies: [], isMesh: false, revision, close });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(dialog()).toBeNull();
  },
  slow,
);

test(
  "a design cut from a downloaded mesh has no STEP, and says why",
  async () => {
    rememberFormat("step");
    const { host, page, button, press, exporting, ready } = await changedSince();
    const copy = new OpenDesign("Sensor case", plate, {}, start);
    await built(copy);
    await exporting();
    expect(button("STEP").getAttribute("aria-pressed")).toBe("true");
    const bodies = [{ id: "s_plate/1", name: "Plate" }];
    host.opening.resolve({ design: copy, seen: 1, bodies, isMesh: true, revision, close: () => copy.close() });
    await ready();

    expect(button("3MF").getAttribute("aria-pressed")).toBe("true");
    expect(button("STEP")).toHaveProperty("disabled", true);
    expect(page.getByText("STEP is unavailable because this design was cut from a downloaded mesh.")).toBeTruthy();
    expect(page.getByLabelText("Mesh detail")).toBeTruthy();
    await press("STL");
    await ready();
    expect(button("STL").getAttribute("aria-pressed")).toBe("true");
    expect(button("STEP")).toHaveProperty("disabled", true);
  },
  slow,
);

test(
  "a design of exact solids offers STEP and says nothing about it",
  async () => {
    const { page, button, exporting, ready } = await edit();
    await exporting();
    await ready();

    expect(button("STEP")).toHaveProperty("disabled", false);
    expect(page.queryByText(/STEP is unavailable/)).toBeNull();
  },
  slow,
);
