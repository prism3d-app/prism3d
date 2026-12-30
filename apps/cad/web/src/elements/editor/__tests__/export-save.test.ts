import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, waitFor, within } from "@testing-library/dom";
import { html, LitElement } from "lit";
import { OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { lastFormat } from "../../../export/preference";
import { revision } from "../../../open/__tests__/library";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { CadExport } from "../export";
import { madeWith } from "../export-save";
import type { ExportSource } from "../export-source";

const slow = { timeout: 15_000 };
const plate = {
  ...EMPTY_DESIGN,
  steps: [sketched("s_base", "0 mm", "40 mm"), raised("s_plate", "s_base", "10 mm")],
  bodies: [{ id: "s_plate/1", name: "Plate" }],
};
const start = () => new LocalWorker({ types, start: async () => new OtherEngine() });
const built = (design: OpenDesign) =>
  waitFor(() => expect(design.shown).toMatchObject({ isBuilding: false, view: { bodies: ["s_plate/1"] } }));

/** What Projects publishes, without Library behind it. `answer` ends the save that is on its way. */
class Form extends HTMLElement {
  from: unknown;
  name = "";
  tool = "";
  settings: string | undefined;
  give: (() => Promise<Blob | undefined>) | undefined;
  readonly given: (Blob | undefined)[] = [];
  resets = 0;
  answer = Promise.withResolvers<typeof revision | undefined>();

  reset() {
    this.resets += 1;
  }

  async save() {
    this.given.push(await this.give?.());
    return this.answer.promise;
  }
}
customElements.define("cad-export-save-form", Form);

const placed: string[] = [];
let form = new Form();
const withProjects = () =>
  new BrowserRuntime({
    installed: [{ id: "projects", apiBase: "/api/projects/" }],
    placeElement: async (owner, tag) => {
      placed.push(`${owner} ${tag}`);
      return form;
    },
  });

/** Only the menu and the dialog, with a stand-in for opening the revision in Library. */
class Host extends LitElement {
  design: OpenDesign | undefined;
  runtime = withProjects();
  opening = Promise.withResolvers<ExportSource | undefined>();
  readonly export = new CadExport(this, () => this.opening.promise);

  protected override createRenderRoot() {
    return this;
  }

  protected override render() {
    return html`${this.export.tool()}${this.export.render()}`;
  }
}
customElements.define("cad-export-save-host", Host);

beforeEach(() => {
  freshStorage();
  localStorage.clear();
  placed.length = 0;
  form = new Form();
});

afterEach(() => {
  document.body.replaceChildren();
  mock.restore();
});

async function exporting(design: OpenDesign, runtime = withProjects()) {
  await built(design);
  const host = Object.assign(new Host(), { design, runtime });
  document.body.append(host);
  await host.updateComplete;
  const page = within(host);
  const button = (name: string) => page.getByRole("button", { name, hidden: true });
  const press = async (name: string) => {
    fireEvent.click(button(name));
    await host.updateComplete;
  };
  await press("More");
  fireEvent.click(page.getByRole("menuitem", { name: /^Export…/, hidden: true }));
  await host.updateComplete;
  const ready = () => waitFor(() => expect(button("Download")).toHaveProperty("disabled", false));
  const names = () => page.getAllByRole("button", { hidden: true }).map(({ textContent }) => textContent?.trim());
  return { host, page, button, press, ready, names };
}

const inLibrary = () => new OpenDesign("Sensor case", plate, { saved: revision }, start);

test(
  "a design in a project saves its export there, and Projects says how that went while the dialog stays open",
  async () => {
    const { host, page, button, press, ready, names } = await exporting(inLibrary());
    await ready();
    expect(page.getByText("Sensor case.cad · Weather station · Revision 3")).toBeTruthy();
    expect(names().slice(-3)).toEqual(["Download", "Save to project", "Cancel"]);
    expect(placed).toEqual(["projects projects-save-export"]);
    expect(host.contains(form)).toBe(true);

    await press("Save to project");
    await waitFor(() => expect(form.given).toHaveLength(1));
    expect(button("Save to project")).toHaveProperty("disabled", true);
    expect([form.from, form.name, form.tool, form.settings]).toEqual([
      revision,
      "Sensor case.3mf",
      "Prism3D CAD",
      "Fine detail, millimeters",
    ]);
    expect(form.given[0]?.type).toBe("model/3mf");
    expect(lastFormat()).toBe("3mf");
    form.answer.resolve({ ...revision, fileName: "Sensor case.3mf" });
    await waitFor(() => expect(button("Save to project")).toHaveProperty("disabled", false));
    expect(host.querySelector("dialog")?.open).toBe(true);

    // Another choice is another file, so what Projects said about the last one goes.
    const before = form.resets;
    await press("STEP");
    expect(form.resets).toBe(before + 1);
    form.answer = Promise.withResolvers();
    await ready();
    await press("Save to project");
    await waitFor(() => expect(form.given).toHaveLength(2));
    expect([form.name, form.settings]).toEqual(["Sensor case.step", undefined]);
    form.answer.resolve({ ...revision, fileName: "Sensor case.step" });
    await waitFor(() => expect(lastFormat()).toBe("step"));
  },
  slow,
);

test(
  "an export that was not saved is not the format used last",
  async () => {
    const { button, press, ready } = await exporting(inLibrary());
    await ready();
    await press("STL");
    await ready();

    await press("Save to project");
    await waitFor(() => expect(form.given).toHaveLength(1));
    form.answer.resolve(undefined);

    await waitFor(() => expect(button("Save to project")).toHaveProperty("disabled", false));
    expect(lastFormat()).toBe("3mf");
  },
  slow,
);

test(
  "a design with changes since its revision saves the export of that revision",
  async () => {
    const design = inLibrary();
    await built(design);
    await design.run({ type: "body.rename", body: "s_plate/1", name: "Changed plate" });
    await waitFor(() => expect(design.isSaved).toBe(false));
    const copy = new OpenDesign("Sensor case", plate, {}, start);
    await built(copy);
    const { host, press, ready } = await exporting(design);
    const older = { ...revision, revisionId: "r2", revision: 2 };
    const bodies = [{ id: "s_plate/1", name: "Plate" }];
    host.opening.resolve({ design: copy, seen: 1, bodies, isMesh: false, revision: older, close: () => copy.close() });
    await ready();

    await press("Save to project");

    await waitFor(() => expect(form.given).toHaveLength(1));
    expect(form.from).toEqual(older);
  },
  slow,
);

test(
  "Save to project is not offered for a design that is in no project, or when Projects cannot be loaded",
  async () => {
    const unsaved = await exporting(new OpenDesign("Case", plate, {}, start));
    await unsaved.ready();
    expect(unsaved.names().slice(-2)).toEqual(["Download", "Cancel"]);
    expect(placed).toEqual([]);
    await unsaved.press("Cancel");
    unsaved.host.remove();

    const without = await exporting(inLibrary(), new BrowserRuntime({ installed: [] }));
    await without.ready();
    expect(without.names().slice(-2)).toEqual(["Download", "Cancel"]);
  },
  slow,
);

test(
  "a form that arrives after the dialog was closed is not shown",
  async () => {
    const arriving = Promise.withResolvers<HTMLElement>();
    const runtime = new BrowserRuntime({
      installed: [{ id: "projects", apiBase: "/api/projects/" }],
      placeElement: () => arriving.promise,
    });
    const { host, press } = await exporting(inLibrary(), runtime);
    await press("Cancel");

    arriving.resolve(form);
    await Promise.resolve();
    await host.updateComplete;

    expect(host.contains(form)).toBe(false);
  },
  slow,
);

test("Projects is told how the file was made only where there was a choice", () => {
  const all = [
    { id: "a", name: "Case" },
    { id: "b", name: "Lid" },
  ];
  const both = new Set(["a", "b"]);
  const mesh = { format: "stl", unit: "in", detail: "coarse", bodies: both } as const;

  expect(madeWith(mesh, all)).toBe("Coarse detail, inches");
  expect(madeWith({ ...mesh, bodies: new Set(["b"]) }, all)).toBe("Coarse detail, inches. Bodies: Lid");
  expect(madeWith({ ...mesh, format: "step" }, all)).toBeUndefined();
  expect(madeWith({ ...mesh, format: "step", bodies: new Set(["a"]) }, all)).toBe("Bodies: Case");
});
