import { afterEach, expect, test } from "bun:test";
import { screen } from "@testing-library/dom";
import { cleanupProjectsFixture, projectsFixture, user } from "../../../screen/__tests__/fixture";
import { element } from "../save-export";

afterEach(cleanupProjectsFixture);

const files = "/api/projects/library/p1/files";
const from = {
  projectId: "p1",
  projectTitle: "Weather station",
  fileId: "f1",
  revisionId: "r3",
  revision: 3,
  fileName: "Sensor case.cad",
};

const revision = (id: string, parent_revision_id: string | null, file_name: string, saved_at: string) => ({
  id,
  parent_revision_id,
  size: 1,
  origin: "local_upload",
  saved_by: "ada",
  derivation: null,
  file_name,
  sha256: null,
  saved_at,
});
type Revision = ReturnType<typeof revision>;

const file = (id: string, model_id: string | null, revisions: Revision[]) => ({
  id,
  model_id,
  file_name: revisions[0]?.file_name ?? "",
  kind: "mesh",
  revisions,
});
type Stored = ReturnType<typeof file>;

const day = (number: number) => `2026-06-0${number}T10:00:00Z`;
const design = () => file("f1", "m1", [revision("r3", null, "Sensor case.cad", day(1))]);
const exported = () =>
  file("f2", "m1", [
    revision("e1", null, "Sensor case.3mf", day(2)),
    revision("e2", "e1", "Sensor case.3mf", day(3)),
    revision("e3", "e1", "Sensor case.3mf", day(4)),
  ]);

function sentForm(body: unknown) {
  if (!(body instanceof FormData)) throw new TypeError("Expected a form");
  const sent = body.get("file");
  if (!(sent instanceof File)) throw new TypeError("Expected a file");
  return {
    id: String(body.get("save_id")),
    parent: body.get("parent_revision_id"),
    model: body.get("model_id"),
    name: sent.name,
    derivation: JSON.parse(String(body.get("derivation"))) as unknown,
  };
}

type Routes = NonNullable<Parameters<typeof projectsFixture>[0]>;

/** A Library with those files. `lose` drops the answer to the next save, after it is saved or before. */
function setUp(stored: Stored[] = [design()], routes: Routes = {}) {
  const ids = new Map<string, { file_id: string; revision_id: string }>();
  let lost: "answer" | "request" | undefined;
  const api = projectsFixture({
    [`GET ${files}`]: () => ({ body: { files: stored } }),
    [`POST ${files}`]: ({ body }) => {
      const lose = lost;
      lost = undefined;
      if (lose === "request") throw new TypeError("Offline");
      const { id, parent, name } = sentForm(body);
      const known = ids.get(id);
      const before = stored.find(({ revisions }) => revisions.some((one) => one.id === parent));
      const count = stored.flatMap(({ revisions }) => revisions).length;
      const made = known ?? { file_id: before?.id ?? `f${stored.length + 1}`, revision_id: `n${count + 1}` };
      if (!known) {
        const next = revision(made.revision_id, parent === null ? null : String(parent), name, day(9));
        if (before) before.revisions.push(next);
        else stored.push(file(made.file_id, "m1", [next]));
      }
      ids.set(id, made);
      if (lose === "answer") throw new TypeError("Offline");
      return { status: known ? 200 : 201, body: made };
    },
    ...routes,
  });
  const given = new Blob(["solid"]);
  const options = { from, name: "Sensor case.3mf", tool: "Prism3D CAD", settings: "Fine, millimeters" };
  const view = api.mount("projects-save-export", element, { ...options, give: async () => given });
  const events: unknown[] = [];
  view.addEventListener("projects-export-saved", (event) => {
    if (event instanceof CustomEvent) events.push(event.detail);
  });
  const lose = (what: "answer" | "request") => {
    lost = what;
  };
  const sent = () => api.sent("POST", files).map(({ body }) => sentForm(body));
  return { api, view, events, stored, lose, sent };
}

const made = { revision_ids: ["r3"], tool: "Prism3D CAD", settings: "Fine, millimeters" };
const place = { projectId: "p1", projectTitle: "Weather station", fileName: "Sensor case.3mf" };

test("the first export of a design starts a file beside it that says what it was made from", async () => {
  const { view, events, sent } = setUp();
  expect(view.textContent?.trim()).toBe("");

  const saving = view.save();
  expect(await view.save()).toBeUndefined();
  expect(await screen.findByRole("status")).toHaveProperty("textContent", "Saving Sensor case.3mf to Weather station…");
  const saved = await saving;

  expect(saved).toEqual({ ...place, fileId: "f2", revisionId: "n2", revision: 1 });
  expect(events).toEqual([saved]);
  expect(sent()).toMatchObject([{ parent: null, model: "m1", name: "Sensor case.3mf", derivation: made }]);
  expect((await screen.findByRole("status")).textContent).toBe(
    "Saved Sensor case.3mf to Weather station as revision 1.",
  );
});

test("an export of the same name becomes the next revision after the one saved last", async () => {
  const { view, sent } = setUp([design(), exported()]);
  view.settings = undefined;

  const saved = await view.save();

  expect(saved).toEqual({ ...place, fileId: "f2", revisionId: "n5", revision: 4 });
  expect(sent()).toMatchObject([{ parent: "e3", model: null, derivation: { ...made, settings: null } }]);
});

test("another export is saved after the page shows it, and what was said before is gone", async () => {
  const { view, sent } = setUp();
  await view.save();

  view.reset();
  await view.updateComplete;
  expect(view.textContent?.trim()).toBe("");
  const again = await view.save();

  expect(again).toMatchObject({ fileId: "f2", revision: 2 });
  expect(sent().map(({ parent }) => parent)).toEqual([null, "n2"]);
  expect(new Set(sent().map(({ id }) => id)).size).toBe(2);
});

test("a save whose answer was lost is asked about again and not saved twice", async () => {
  const { view, events, stored, lose, sent } = setUp();
  lose("answer");

  expect(await view.save()).toBeUndefined();
  expect((await screen.findByRole("alert")).textContent?.trim().replace(/\s+/g, " ")).toBe(
    "Sensor case.3mf was not saved. The connection to Library was interrupted. Check the connection and try again.",
  );
  const saved = await view.save();

  expect(saved).toMatchObject({ fileId: "f2", revisionId: "n2", revision: 1 });
  expect(events).toEqual([saved]);
  expect(stored).toHaveLength(2);
  const [first, second] = sent();
  expect(second).toEqual(first);
});

test("a save whose answer came after access changed is asked about again and not saved twice", async () => {
  const { api, view, stored, sent } = setUp();
  const late = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  api.route(`POST ${files}`, async ({ body }) => {
    stored.push(file("f2", "m1", [revision("n2", null, sentForm(body).name, day(9))]));
    arrived.resolve();
    await late.promise;
    return { status: 201, body: { file_id: "f2", revision_id: "n2" } };
  });
  const first = view.save();
  await arrived.promise;
  api.runtime.setSession(null);
  late.resolve();
  expect(await first).toBeUndefined();
  await screen.findByRole("alert");

  api.runtime.setSession(user);
  api.route(`POST ${files}`, { status: 200, body: { file_id: "f2", revision_id: "n2" } });
  const saved = await view.save();

  expect(saved).toMatchObject({ fileId: "f2", revisionId: "n2", revision: 1 });
  const [before, after] = sent();
  expect(after).toEqual(before);
});

test("a save that never arrived is tried again", async () => {
  const { view, stored, lose } = setUp();
  lose("request");

  expect(await view.save()).toBeUndefined();
  await screen.findByRole("alert");
  const saved = await view.save();

  expect(saved).toMatchObject({ revision: 1 });
  expect(stored).toHaveLength(2);
});

test("what Library refuses is said in its words", async () => {
  const refused = { status: 422, body: { error: "The project’s storage is full." } };
  const { view, events } = setUp([design()], { [`POST ${files}`]: refused });

  expect(await view.save()).toBeUndefined();

  expect((await screen.findByRole("alert")).textContent?.trim().replace(/\s+/g, " ")).toBe(
    "Sensor case.3mf was not saved. The project’s storage is full.",
  );
  expect(events).toEqual([]);
});

test("a design that is no longer in the project is not exported to it", async () => {
  const { view, sent } = setUp([exported()]);

  expect(await view.save()).toBeUndefined();

  expect((await screen.findByRole("alert")).textContent?.trim().replace(/\s+/g, " ")).toBe(
    "Sensor case.3mf was not saved. This project is no longer in Library, or you can’t change it.",
  );
  expect(sent()).toEqual([]);
});

test("a project that can no longer be read says so", async () => {
  const { view } = setUp([design()], { [`GET ${files}`]: { status: 404, body: { error: "Not found" } } });

  expect(await view.save()).toBeUndefined();

  expect((await screen.findByRole("alert")).textContent?.trim().replace(/\s+/g, " ")).toBe(
    "Sensor case.3mf was not saved. This project is no longer in Library, or you can’t change it.",
  );
});

test("the file is named with what is known when the project cannot be read again", async () => {
  let reads = 0;
  const { view } = setUp([design(), exported()], {
    [`GET ${files}`]: () => {
      reads += 1;
      return reads === 1 ? { body: { files: [design(), exported()] } } : { status: 500, body: {} };
    },
  });

  const saved = await view.save();

  expect(saved).toEqual({ ...place, fileId: "f2", revisionId: "n5", revision: 4 });
});

test("an answer without the new revision leaves the save unknown", async () => {
  const { view } = setUp([design()], { [`POST ${files}`]: { status: 201, body: {} } });

  expect(await view.save()).toBeUndefined();

  await screen.findByRole("alert");
});

test("nothing is saved without a file, a name or the revision it was made from", async () => {
  const { view, sent } = setUp();
  view.give = async () => undefined;

  expect(await view.save()).toBeUndefined();
  expect((await screen.findByRole("alert")).textContent?.trim().replace(/\s+/g, " ")).toBe(
    "Sensor case.3mf was not saved. The file couldn’t be read.",
  );
  view.name = "";
  expect(await view.save()).toBeUndefined();
  view.from = undefined;
  expect(await view.save()).toBeUndefined();
  await view.updateComplete;

  expect(view.textContent?.trim()).toBe("");
  expect(sent()).toEqual([]);
});
