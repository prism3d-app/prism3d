import { afterEach, expect, test } from "bun:test";
import type { ChooseFiles } from "@prism3d/shared/library";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import type { FileRevision, ProjectFile, ProjectHistory } from "../../../project-files/file-api";
import { cleanupProjectsFixture, projectsFixture, type Sent, user } from "../../../screen/__tests__/fixture";
import type { Project } from "../../../screen/library";
import { element } from "../open-revision";

afterEach(cleanupProjectsFixture);

const project: Project = {
  id: "project-1",
  title: "Enclosure",
  source_url: null,
  creator: null,
  license: null,
  file_name: "Current.step",
  revision_id: "r4",
  location_id: "workshop",
  location_revision: "l1",
  location_name: "Workshop Library",
  can_move: false,
  organization: { stage: null, priority: "normal", status: "active" },
};

const revision = (id: string, parent_revision_id: string | null, day: number, file_name: string): FileRevision => ({
  id,
  parent_revision_id,
  file_name,
  saved_at: `2026-12-0${day}T12:00:00Z`,
  derivation: null,
  size: 10,
  sha256: null,
  origin: "revision",
  saved_by: "ada",
});

const file = (id: string, file_name: string, revisions: FileRevision[]): ProjectFile => ({
  id,
  file_name,
  model_id: null,
  kind: "source",
  revisions,
});

const history: ProjectHistory = {
  files: [
    file("housing", "Current.step", [
      revision("r1", null, 1, "Housing.cad"),
      revision("r2", "r1", 2, "Housing.cad"),
      revision("r3", "r1", 3, "Branched.CAD"),
      revision("r4", "r3", 4, "Current.step"),
    ]),
    file("lid", "Lid.cad", [revision("r5", null, 5, "Lid.cad")]),
    file("insert", "Insert.cad", [revision("r6", null, 6, "Insert.stl")]),
  ],
};
const projectRead = "GET /api/projects/library/project-1";
const filesRead = `${projectRead}/files`;
const selection = { projectId: "project-1", fileId: "housing", revisionId: "r3" };
const choice: ChooseFiles = { extensions: ["cad"], noun: "CAD design" };
const expected = {
  ...selection,
  projectTitle: "Enclosure",
  fileName: "Branched.CAD",
  revision: 3,
  branchedFrom: 1,
};

function open(routes: Parameters<typeof projectsFixture>[0] = {}, target = selection) {
  const api = projectsFixture({ [projectRead]: { body: project }, [filesRead]: { body: history }, ...routes });
  const events: unknown[] = [];
  // Listen on the parent: a non-bubbling event would never open the consumer's editor.
  const parent = document.createElement("section");
  parent.addEventListener("projects-file-chosen", (event) => {
    if (event instanceof CustomEvent) events.push(event.detail);
  });
  document.body.append(parent);
  const view = api.mount("projects-open-revision", element, { selection: target, choice });
  parent.append(view);
  return { api, view, events };
}

function holdHistory() {
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const answer = Promise.withResolvers<{ body: ProjectHistory }>();
  return {
    read: (_sent: Sent, init: RequestInit) => {
      started.resolve(init.signal);
      return answer.promise;
    },
    started: started.promise,
    finish: () => answer.resolve({ body: history }),
  };
}

async function expectUnavailable() {
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("unavailable");
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
}

test("only the exact older revision is published once, with its verified filename and branch number", async () => {
  const pending = holdHistory();
  const { view, events } = open({ [filesRead]: pending.read });
  await pending.started;
  expect(screen.getByRole("status")).toBeInstanceOf(HTMLElement);
  expect(events).toEqual([]);
  pending.finish();
  await waitFor(() => expect(events).toEqual([expected]));
  view.requestUpdate();
  await view.updateComplete;
  expect(events).toEqual([expected]);
});

test.each([
  { fileId: "lid", revisionId: "r3" },
  { fileId: "nonexistent", revisionId: "r3" },
  { fileId: "housing", revisionId: "nonexistent" },
])("a missing or mismatched file and revision pair is unavailable (%j)", async (target) => {
  const { events } = open({}, { projectId: selection.projectId, ...target });
  await expectUnavailable();
  expect(events).toEqual([]);
});

test("an incompatible revision is unavailable even if its file summary has an allowed extension", async () => {
  const { events } = open({}, { projectId: selection.projectId, fileId: "insert", revisionId: "r6" });
  await expectUnavailable();
  expect(events).toEqual([]);
});

test("a different project in the project response cannot satisfy the route", async () => {
  const { events } = open({ [projectRead]: { body: { ...project, id: "different-project" } } });
  await expectUnavailable();
  expect(events).toEqual([]);
});

test("a signed-out visit does not request or publish project data", async () => {
  const { api, events } = open();
  api.runtime.setSession(null);
  await expectUnavailable();
  expect(api.requests).toEqual([]);
  expect(events).toEqual([]);
});

test.each([401, 403, 404])(
  "an inaccessible project never displays or emits protected metadata (%s)",
  async (status) => {
    const { view, events } = open({ [projectRead]: { status, body: project } });
    await expectUnavailable();
    expect(view.textContent).not.toContain(project.title);
    expect(view.textContent).not.toContain(expected.fileName);
    expect(events).toEqual([]);
  },
);

test("files denied after a successful project read do not expose the verified project title", async () => {
  const { view, events } = open({ [filesRead]: { status: 403 } });
  await expectUnavailable();
  expect(view.textContent).not.toContain(project.title);
  expect(events).toEqual([]);
});

test("access changing during the files read discards the old session's success", async () => {
  const pending = holdHistory();
  const { api, events } = open({ [filesRead]: pending.read });
  const signal = await pending.started;
  api.route(projectRead, { status: 403 });
  api.runtime.setSession({ ...user, access: { ...user.access, version: 2 } });
  pending.finish();
  await expectUnavailable();
  expect(signal?.aborted).toBe(true);
  expect(events).toEqual([]);
});

test("when the selected revision changes, the previous request cannot publish", async () => {
  const pending = holdHistory();
  const { view, api, events } = open({ [filesRead]: pending.read });
  const signal = await pending.started;
  api.route(filesRead, { body: history });
  const next = { ...selection, fileId: "lid", revisionId: "r5" };
  view.selection = next;
  await waitFor(() =>
    expect(events).toEqual([{ ...next, projectTitle: "Enclosure", revision: 1, fileName: "Lid.cad" }]),
  );
  pending.finish();
  expect(signal?.aborted).toBe(true);
});

test("disconnect releases the pending read and a new visit checks access again", async () => {
  const pending = holdHistory();
  const { view, api, events } = open({ [filesRead]: pending.read });
  view.addEventListener("projects-file-chosen", () => events.push("heard on element"));
  const signal = await pending.started;
  view.remove();
  expect(signal?.aborted).toBe(true);
  pending.finish();
  api.route(projectRead, { status: 404 });
  document.body.append(view);
  await expectUnavailable();
  expect(events).toEqual([]);
});

test("another visit cannot use a previous success after the server denies access", async () => {
  const { view, api, events } = open();
  await waitFor(() => expect(events).toEqual([expected]));
  view.remove();
  api.route(projectRead, { status: 403 });
  const next = api.mount("projects-open-revision", element, { selection, choice });
  next.addEventListener("projects-file-chosen", () => events.push("stale success"));
  await expectUnavailable();
  expect(events).toEqual([expected]);
});

test("retry after a transient history failure rechecks the project before opening", async () => {
  const { api, events } = open({ [filesRead]: { status: 503 } });
  expect((await screen.findByRole("alert")).dataset["error"]).toBe("load_failed");
  expect(events).toEqual([]);
  api.route(projectRead, { body: { ...project, title: "Renamed enclosure" } });
  api.route(filesRead, { body: history });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(events).toEqual([{ ...expected, projectTitle: "Renamed enclosure" }]));
  expect(screen.queryByRole("alert")).toBeNull();
});
