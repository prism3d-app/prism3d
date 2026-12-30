import { beforeEach, expect, test } from "bun:test";
import { BrowserRuntime, type FetchApi } from "@prism3d/shared/runtime";
import { waitFor } from "@testing-library/dom";
import { kinds, OtherEngine, raised, sketched, types } from "../../../build/__tests__/steps";
import { EMPTY_DESIGN } from "../../../design/design";
import { StepTypes } from "../../../design/step-types";
import { freshStorage } from "../../../drafts/__tests__/fresh";
import { revision } from "../../../open/__tests__/library";
import { LocalWorker } from "../../../open/__tests__/workers";
import { OpenDesign } from "../../../open/open-design";
import { canExport, savedSource, shownSource } from "../export-source";

beforeEach(freshStorage);

const slow = { timeout: 15_000 };
const session = { epoch: 1, access: { role: "user", profile: "maker", version: 1, printer_ids: null } } as const;
const plate = {
  ...EMPTY_DESIGN,
  steps: [sketched("s_base", "0 mm", "40 mm"), raised("s_plate", "s_base", "10 mm")],
  bodies: [{ id: "s_plate/1", name: "Plate" }],
};
const start = () => new LocalWorker({ types, start: async () => new OtherEngine() });

function library(fetch: FetchApi) {
  const runtime = new BrowserRuntime({ installed: [{ id: "projects", apiBase: "/api/projects/" }], fetch });
  runtime.setSession(session);
  return runtime;
}

/** Every design that was opened for an export. */
function opener() {
  const opened: OpenDesign[] = [];
  const open = (name: string, file: Blob) => {
    const design = new OpenDesign(name, file, {}, start);
    opened.push(design);
    return design;
  };
  return { opened, open };
}

test(
  "the revision in Library is built beside the open design, and let go of when the export is done",
  async () => {
    const original = new OpenDesign("Sensor case", plate, {}, start);
    await waitFor(() => expect(canExport(original)).toBe(true));
    expect(shownSource(original)).toMatchObject({ seen: 1, bodies: [{ id: "s_plate/1", name: "Plate" }] });
    const file = await original.pack();
    original.close();
    const asked: string[] = [];
    const runtime = library(async (url) => {
      asked.push(url);
      return new Response(file);
    });
    const { opened, open } = opener();
    const source = await savedSource(runtime, revision, open);
    expect(asked).toEqual(["/api/projects/library/p1/revisions/r3/original"]);
    expect(source).toMatchObject({ revision, bodies: [{ id: "s_plate/1", name: "Plate" }] });
    expect(source?.design).toBe(opened[0] as OpenDesign);
    expect(source?.design.name).toBe("Sensor case");
    const exported = await source?.design.export({
      seen: source.seen,
      bodies: source.bodies,
      file: { format: "step" },
      title: "Sensor case",
    });
    expect((await exported?.file.text())?.startsWith("ISO-10303-21;")).toBe(true);
    source?.close();
    expect(await source?.design.pack()).toBeUndefined();
  },
  slow,
);

test("a revision that Library does not give opens nothing", async () => {
  const { opened, open } = opener();
  const runtime = library(async () => new Response(null, { status: 404 }));
  expect(await savedSource(runtime, revision, open)).toBeUndefined();
  expect(opened).toEqual([]);
});

test("a file that is not a design is closed again", async () => {
  const { opened, open } = opener();
  const runtime = library(async () => new Response("not a design"));
  expect(await savedSource(runtime, revision, open)).toBeUndefined();
  expect(opened.length).toBe(1);
  expect(await opened[0]?.pack()).toBeUndefined();
});

test("a design with nothing built has nothing to export", async () => {
  const empty = new OpenDesign("Empty", EMPTY_DESIGN, {}, start);
  await waitFor(() => expect(empty.shown.isBuilding).toBe(false));
  expect(canExport(empty)).toBe(false);
  expect(shownSource(empty)).toBeUndefined();
  empty.close();
});

test(
  "a design with a step that makes triangles is a mesh, unless that step is off",
  async () => {
    const meshTypes = new StepTypes(
      kinds.map((kind) => (kind.type === "sketch" ? { ...kind, mesh: true as const } : kind)),
    );
    const design = new OpenDesign("Scan", plate, {}, start);
    await waitFor(() => expect(canExport(design)).toBe(true));

    expect(shownSource(design)?.isMesh).toBe(false);
    expect(shownSource(design, meshTypes)?.isMesh).toBe(true);

    const spare = { ...sketched("s_spare", "50 mm", "5 mm"), enabled: false };
    const solid = new StepTypes(
      kinds.map((kind) => (kind.type === "extrude" ? kind : { ...kind, mesh: true as const })),
    );
    const other = new OpenDesign("Scan", { ...plate, steps: [...plate.steps, spare] }, {}, start);
    await waitFor(() => expect(canExport(other)).toBe(true));
    expect(shownSource(other, solid)?.isMesh).toBe(true);
    const offOnly = new StepTypes(
      kinds.map((kind) => (kind.type === "slot" ? { ...kind, mesh: true as const } : kind)),
    );
    expect(shownSource(other, offOnly)?.isMesh).toBe(false);
    design.close();
    other.close();
  },
  slow,
);
