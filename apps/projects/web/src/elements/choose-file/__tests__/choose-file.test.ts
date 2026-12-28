import { afterEach, expect, test } from "bun:test";
import type { ChooseFiles } from "@prism3d/shared/library";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import type { SavedFile } from "../../../project-files/saved-file";
import { cleanupProjectsFixture, projectsFixture } from "../../../screen/__tests__/fixture";
import { element } from "../choose-file";

afterEach(cleanupProjectsFixture);

const library = "GET /api/projects/library";
const filesOf = (id: string) => `${library}/${id}/files`;
const project = (id: string, title: string) => ({
  id,
  title,
  source_url: null,
  creator: null,
  license: null,
  file_name: "part.step",
  revision_id: "r0",
  location_id: "workshop",
  location_revision: "l1",
  location_name: "Workshop Library",
  can_move: false,
  organization: { stage: null, priority: "normal", status: "active" },
});
const list = (...projects: object[]) => ({ body: { storage_configured: true, projects } });
const revision = (id: string, parent: string | null, day: number, file_name = "Sensor case.cad") => ({
  id,
  file_name,
  parent_revision_id: parent,
  derivation: null,
  size: 10,
  sha256: null,
  saved_at: `2026-12-${String(day).padStart(2, "0")}T12:00:00Z`,
  origin: "revision",
  saved_by: "ada",
});
const file = (id: string, ...revisions: ReturnType<typeof revision>[]) => ({
  id,
  model_id: null,
  file_name: revisions[0]?.file_name,
  kind: "source",
  revisions,
});
const station = project("p1", "Weather station");
const lamp = project("p2", "Desk lamp");
const history = {
  body: {
    files: [
      file("f1", revision("r1", null, 1), revision("r2", "r1", 2), revision("r3", "r1", 5)),
      file("f2", revision("r4", null, 4, "Lid.CAD")),
      file("f3", revision("r5", null, 6, "Lid.scad")),
    ],
  },
};

function choose(
  routes: Parameters<typeof projectsFixture>[0],
  options?: Parameters<typeof projectsFixture>[1],
  choice: ChooseFiles = { extensions: ["cad"], noun: "CAD design" },
) {
  const api = projectsFixture(routes, options);
  const events: unknown[] = [];
  const view = api.mount("projects-choose-file", element, { choice });
  view.addEventListener("projects-file-chosen", (event) => {
    if (event instanceof CustomEvent) events.push(event.detail satisfies SavedFile);
  });
  view.addEventListener("projects-choose-cancel", () => events.push("cancel"));
  return { api, events };
}

const buttons = () => screen.getAllByRole("button").map((button) => button.textContent?.replaceAll(/\s+/g, " ").trim());

test("a multi-type consumer gets explicitly selectable older revisions and no unrelated files", async () => {
  const { events, api } = choose(
    {
      [library]: list(station),
      [filesOf("p1")]: {
        body: {
          files: [
            ...history.body.files,
            file("f4", revision("r6", null, 6, "Cover.3MF")),
            file("f5", revision("r7", null, 7, "Cap.stp")),
            file("f6", revision("r8", null, 7, "Fixture.gcode")),
          ],
        },
      },
    },
    undefined,
    { extensions: ["3mf", "cad", "stp"], noun: "Slicer model", history: true },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Weather station" }));
  fireEvent.click(await screen.findByRole("button", { name: /Sensor case\.cad Revision 1/ }));
  expect(events).toEqual([expect.objectContaining({ revisionId: "r1", fileId: "f1", projectId: "p1" })]);
  expect(screen.getByRole("button", { name: /Cover\.3MF/ })).toBeDefined();
  expect(screen.getByRole("button", { name: /Cap\.stp/ })).toBeDefined();
  expect(screen.queryByRole("button", { name: /gcode|scad/ })).toBeNull();
  expect(api.requests.map(({ path, query }) => path + query)).toEqual([
    "/api/projects/library?extension=3mf%2Ccad%2Cstp",
    "/api/projects/library/p1/files",
  ]);
});

test("it asks for the projects that have such a file, and search narrows them by title", async () => {
  const { api } = choose({ [library]: list(station, lamp) });
  await screen.findByRole("button", { name: "Weather station" });
  expect(api.requests.map(({ path, query }) => path + query)).toEqual(["/api/projects/library?extension=cad"]);
  const search = screen.getByRole("searchbox", { name: "Search projects" });
  fireEvent.input(search, { target: { value: " LAMP " } });
  await waitFor(() => expect(buttons()).toEqual(["Desk lamp", "Cancel"]));
  fireEvent.input(search, { target: { value: "boat" } });
  expect(await screen.findByText("No projects match “boat”.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  await screen.findByRole("button", { name: "Weather station" });
  expect(document.activeElement).toBe(search);
});

test("the saved G-code row is preview only and still reports the exact older revision", async () => {
  const { events } = choose(
    {
      [library]: list(station),
      [filesOf("p1")]: {
        body: {
          files: [
            file("slice", revision("early", null, 1, "Collar.GCODE"), revision("later", "early", 2, "Collar.GCODE")),
          ],
        },
      },
    },
    undefined,
    { extensions: ["gcode"], noun: "file", history: true },
  );
  fireEvent.click(await screen.findByRole("button", { name: "Weather station" }));
  fireEvent.click(await screen.findByRole("button", { name: "Collar.GCODE Sliced file · Revision 1 · Preview only" }));
  expect(events).toEqual([expect.objectContaining({ fileId: "slice", revisionId: "early", revision: 1 })]);
});

test("the newest revision of each branch can be chosen, newest first, and only of that type", async () => {
  const { events } = choose({ [library]: list(station), [filesOf("p1")]: history });
  fireEvent.click(await screen.findByRole("button", { name: "Weather station" }));
  await screen.findByRole("button", { name: /Revision 3/ });
  const names = buttons().map((name) => name?.split(" · ")[0]);
  expect(names).toEqual([
    "Back",
    "Sensor case.cad Revision 3",
    "Lid.CAD Revision 1",
    "Sensor case.cad Revision 2",
    "Cancel",
  ]);
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Weather station" }));
  fireEvent.click(screen.getByRole("button", { name: /Revision 2/ }));
  expect(events).toEqual([
    {
      projectId: "p1",
      projectTitle: "Weather station",
      fileId: "f1",
      revisionId: "r2",
      revision: 2,
      fileName: "Sensor case.cad",
    },
  ]);
});

test("Back goes back to the list, and Cancel tells the page", async () => {
  const { events } = choose({ [library]: list(station), [filesOf("p1")]: { body: { files: [] } } });
  fireEvent.click(await screen.findByRole("button", { name: "Weather station" }));
  expect(await screen.findByText("This project no longer contains a CAD design.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await screen.findByRole("button", { name: "Weather station" });
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Open from Library" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(events).toEqual(["cancel"]);
});

test("a Library without such a file says so and has nothing to search", async () => {
  choose({ [library]: list() });
  expect(await screen.findByText("No projects in Library contain a CAD design yet.")).toBeTruthy();
  expect(screen.queryByRole("searchbox")).toBeNull();
});

test.each([403, 404])("a project unavailable after selection never shows revisions (%s)", async (status) => {
  choose({ [library]: list(station), [filesOf("p1")]: { status } });
  fireEvent.click(await screen.findByRole("button", { name: "Weather station" }));
  await screen.findByRole("alert");
  expect(buttons()).toEqual(["Back", "Cancel"]);
});

test("a list that fails can be tried again, for the projects and for the files", async () => {
  const { api } = choose({ [library]: { status: 503 }, [filesOf("p1")]: { status: 503 } });
  await screen.findByRole("alert");
  api.route(library, list(station));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  fireEvent.click(await screen.findByRole("button", { name: "Weather station" }));
  await screen.findByRole("alert");
  api.route(filesOf("p1"), history);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("button", { name: /Revision 3/ })).toBeTruthy();
});

test("a signed-out user is asked to sign in and shown no project", async () => {
  choose({ [library]: list(station) }, { path: "/workspace/cad", session: null });
  const link = await screen.findByRole("link", { name: "Sign in" });
  expect(link.getAttribute("href")).toBe("/login?next=%2Fworkspace%2Fcad");
  expect(screen.queryByRole("button", { name: "Weather station" })).toBeNull();
});

test("a missing Supervisor session offers neither local sign-in nor a project", async () => {
  const { api } = choose({ [library]: list(station) }, { session: null, ingressPath: "/ingress" });
  await screen.findByRole("alert");
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByRole("button", { name: "Weather station" })).toBeNull();
  expect(api.requests).toEqual([]);
});
