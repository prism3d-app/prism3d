import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { cleanupProjectsFixture, projectsFixture } from "../../../screen/__tests__/fixture";
import { element } from "../save-revision";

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

const revision = (id: string, parent_revision_id: string | null, size = 1) => ({
  id,
  parent_revision_id,
  size,
  origin: parent_revision_id ? "parent" : "own_design",
  saved_by: "ada",
  derivation: null,
  file_name: "Sensor case.cad",
  sha256: null,
  saved_at: "2026-06-01T10:00:00Z",
});
type Revision = ReturnType<typeof revision>;

const history = (revisions: Revision[]) => ({
  body: { files: [{ id: "f1", model_id: null, file_name: "Sensor case.cad", kind: "source", revisions }] },
});
const three = [revision("r1", null), revision("r2", "r1"), revision("r3", "r2")];

function sentForm(body: unknown) {
  if (!(body instanceof FormData)) throw new TypeError("Expected a form");
  const file = body.get("file");
  if (!(file instanceof File)) throw new TypeError("Expected a file");
  const lock = body.get("lock_session_id");
  return { id: String(body.get("save_id")), lock, parent: body.get("parent_revision_id"), file };
}

type Routes = NonNullable<Parameters<typeof projectsFixture>[0]>;

/** A Library with that history. `lose` drops the answer to the next save, after it is saved or before. */
function setUp(revisions = three, routes: Routes = {}) {
  const stored = [...revisions];
  const ids = new Map<string, string>();
  let lost: "answer" | "request" | undefined;
  const api = projectsFixture({
    [`GET ${files}`]: () => history(stored),
    [`POST ${files}`]: ({ body }) => {
      const lose = lost;
      lost = undefined;
      if (lose === "request") throw new TypeError("Offline");
      const { id, file, parent } = sentForm(body);
      const known = ids.get(id);
      const revision_id = known ?? `r${stored.length + 1}`;
      if (!known) stored.push(revision(revision_id, String(parent), file.size));
      ids.set(id, revision_id);
      if (lose === "answer") throw new TypeError("Offline");
      return { status: known ? 200 : 201, body: { file_id: "f1", revision_id } };
    },
    ...routes,
  });
  const given: Blob[] = [];
  const give = async () => {
    const file = new Blob(["x".repeat(given.length + 10)]);
    given.push(file);
    return file;
  };
  const events: unknown[] = [];
  const view = api.mount("projects-save-revision", element, { from, give, noun: "design" });
  view.addEventListener("projects-save-cancel", () => events.push("cancel"));
  view.addEventListener("projects-file-saved", (event) => {
    if (event instanceof CustomEvent) events.push(event.detail);
  });
  const lose = (what: "answer" | "request") => {
    lost = what;
  };
  return { api, view, given, events, stored, lose };
}

const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const heading = (name: string) => screen.findByRole("heading", { name });
const { revisionId: _, revision: __, ...rest } = from;

test("it saves at once as the next revision of the one it was made from", async () => {
  const { api, view, events, given } = setUp();
  view.lockSession = "s1";
  void view.save();
  void view.save();
  await heading("Saving revision…");
  expect(document.activeElement?.textContent).toBe("Saving revision…");
  expect(screen.getByText("Sensor case.cad · From revision 3")).toBeTruthy();
  view.cancel();
  await waitFor(() => expect(events).toHaveLength(1));
  expect(events).toEqual([{ ...rest, revisionId: "r4", revision: 4, file: given[0] }]);
  const [sent, ...others] = api.sent("POST", files).map(({ body }) => sentForm(body));
  expect([sent?.parent, sent?.lock, sent?.file.name, others.length]).toEqual(["r3", "s1", "Sensor case.cad", 0]);
});

test("a revision that has a newer one asks before it starts a branch", async () => {
  const { api, view, events, given } = setUp([...three, revision("r4", "r3")]);
  void view.save();
  await heading("Start a new branch?");
  expect(document.activeElement?.textContent).toBe("Save branch");
  expect(screen.getByText(/Revision 3 already has a newer revision/)).toBeTruthy();
  await press("Cancel");
  expect(events).toEqual(["cancel"]);
  expect(api.sent("POST", files)).toEqual([]);
  void view.save();
  await heading("Saving revision…");
  await press("Save branch");
  await waitFor(() => expect(events).toHaveLength(2));
  expect(events[1]).toEqual({ ...rest, revisionId: "r5", revision: 5, branchedFrom: 3, file: given[2] });
});

test("a save that never arrived is tried again with the file as it is then", async () => {
  const { view, events, given, stored, lose } = setUp();
  lose("request");
  void view.save();
  await screen.findByText(/The connection to Library was interrupted\. Your design still has all your changes\./);
  expect(screen.getByText(/Check the connection and try again\.\s+Revision 3 has not changed\./)).toBeTruthy();
  await press("Try again");
  await waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({ revision: 4, file: given[1] });
  expect(stored).toHaveLength(4);
});

test("a save whose answer was lost is found again and not saved twice, also when the design has changed", async () => {
  const { view, events, given, stored, lose } = setUp();
  lose("answer");
  void view.save();
  await press("Keep editing");
  void view.save();
  await waitFor(() => expect(events).toHaveLength(2));
  expect(events[1]).toEqual({ ...rest, revisionId: "r4", revision: 4, file: given[0] });
  expect(stored).toHaveLength(4);
});

test("when someone else saved instead of the lost try, it still asks about a branch", async () => {
  const { view, stored, lose } = setUp();
  lose("request");
  void view.save();
  await heading("Could not save");
  stored.push(revision("r4", "r3", 999));
  await press("Try again");
  await heading("Start a new branch?");
});

test("a try is still remembered while Library cannot be reached", async () => {
  const { api, view, events, stored, lose } = setUp();
  lose("answer");
  void view.save();
  await heading("Could not save");
  api.route(`GET ${files}`, { status: 503 });
  await press("Try again");
  await heading("Could not save");
  api.route(`GET ${files}`, () => history(stored));
  await press("Try again");
  await waitFor(() => expect(events).toHaveLength(1));
  expect(stored).toHaveLength(4);
});

test("what Library refuses says why, and the next try is a new one", async () => {
  const refusal = { status: 409, body: { error: "Someone else is editing this file." } };
  const { api, view } = setUp(three, { [`POST ${files}`]: refusal });
  void view.save();
  await screen.findByText(/^\s*Someone else is editing this file\. Your design still has all your changes\./);
  expect(screen.queryByText(/Check the connection/)).toBeNull();
  await press("Try again");
  await waitFor(() => expect(api.sent("POST", files)).toHaveLength(2));
  await heading("Could not save");
  const [first, second] = api.sent("POST", files).map(({ body }) => sentForm(body).id);
  expect(first).not.toBe(second);
});

test.each([
  ["the project is gone", { status: 404 }],
  ["the person has lost access", { status: 403 }],
  ["the file is gone", { body: { files: [] } }],
])("nothing is sent when %s", async (_, answer) => {
  const { api, view } = setUp(three, { [`GET ${files}`]: answer });
  void view.save();
  await screen.findByText(/This file is no longer in Library, or you can’t change it\./);
  expect(api.sent("POST", files)).toEqual([]);
});

test("a revision whose history cannot be read again is the next one", async () => {
  let reads = 0;
  const once = () => (reads++ ? { status: 503 } : history([...three, revision("r4", "r3")]));
  const { view, events } = setUp(three, { [`GET ${files}`]: once });
  void view.save();
  await heading("Start a new branch?");
  reads = 0;
  await press("Save branch");
  await waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({ revision: 5, branchedFrom: 3 });
});

test("a design that has no file to give is not saved", async () => {
  const { api, view } = setUp();
  view.give = async () => undefined;
  void view.save();
  await screen.findByText(/This design is too large to save, or it couldn’t be read\./);
  expect(api.requests).toEqual([]);
});

test("an answer that is thrown away because access changed is not taken for a failure to save", async () => {
  const { api, view, events, stored } = setUp();
  const late = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  api.route(`POST ${files}`, async ({ body }) => {
    const { file } = sentForm(body);
    stored.push(revision("r4", "r3", file.size));
    arrived.resolve();
    await late.promise;
    return { status: 201, body: { file_id: "f1", revision_id: "r4" } };
  });
  void view.save();
  await arrived.promise;
  api.runtime.setSession(null);
  late.resolve();
  await heading("Could not save");
  api.runtime.setSession({ epoch: 1, access: { profile: "ada", version: 1, printer_ids: null, role: "member" } });
  api.route(`POST ${files}`, { status: 200, body: { file_id: "f1", revision_id: "r4" } });
  await press("Try again");
  await waitFor(() => expect(events).toHaveLength(1));
  expect(events[0]).toMatchObject({ revisionId: "r4", revision: 4 });
});
