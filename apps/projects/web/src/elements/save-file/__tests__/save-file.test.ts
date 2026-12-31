import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { cleanupProjectsFixture, projectsFixture, user } from "../../../screen/__tests__/fixture";
import { importScopeHeader } from "../../../screen/upload";
import { element, type NewlySaved } from "../save-file";

afterEach(cleanupProjectsFixture);

const library = "GET /api/projects/library";
const post = "/api/projects/library/grouped";
const receipts = "/api/projects/library/receipts/";
const headers = { [importScopeHeader]: "ada" };
const project = (id: string, title: string, can_move = true) => ({
  id,
  title,
  source_url: null,
  creator: null,
  license: null,
  file_name: "part.step",
  file_count: 8,
  revision_id: "r0",
  location_id: "workshop",
  location_revision: "l1",
  location_name: "Workshop Library",
  can_move,
  organization: { stage: null, priority: "normal", status: "active" },
});
const station = project("p1", "Weather station");
const location = (id: string, is_default: boolean, available = true) => ({
  id,
  name: id,
  kind: "managed",
  is_default,
  available,
});
const stored = (...locations: object[]) => ({ body: { locations } });
const usual = {
  [library]: { headers, body: { storage_configured: true, projects: [station, project("p2", "Not mine", false)] } },
  [`${library}/p1`]: { body: station },
  [`${library}/p1/files`]: { body: { generation: 4, files: [] } },
  "GET /api/projects/storage/destinations": stored(location("attic", false), location("workshop", true)),
};

type Api = ReturnType<typeof projectsFixture>;
type Sent = Api["requests"][number];

function planOf({ body }: Sent) {
  if (!(body instanceof FormData)) throw new TypeError("Expected a form");
  const plan = JSON.parse(String(body.get("plan")));
  const file = body.get(plan.entries[0].id);
  if (!(file instanceof File)) throw new TypeError("Expected a file");
  return { plan, file };
}

const saved = (sent: Sent, project_id: string) => ({
  project_id,
  entries: [{ id: planOf(sent).plan.entries[0].id, file_id: "f1", revision_id: "r1" }],
});

/** The answer to a receipt that Library does not have. */
const missing = { status: 404, headers, body: {} };
const original = {
  projectId: "p1",
  projectTitle: station.title,
  fileId: "original-file",
  revisionId: "r0",
  revision: 1,
  fileName: "Bracket.stl",
};

function setUp(routes: Parameters<typeof projectsFixture>[0] = {}, props: Partial<InstanceType<typeof element>> = {}) {
  const api = projectsFixture({ ...usual, ...routes });
  const given: Blob[] = [];
  const events: ("cancel" | NewlySaved)[] = [];
  const give = async () => {
    const file = new Blob([`version ${given.length + 1}`]);
    given.push(file);
    return file;
  };
  const about = { extension: "cad", noun: "design", name: "Sensor case", summary: "2 bodies", isOwnDesign: true };
  const view = api.mount("projects-save-file", element, { ...about, give, ...props });
  view.addEventListener("projects-save-cancel", () => events.push("cancel"));
  view.addEventListener("projects-file-saved", (event) => {
    if (event instanceof CustomEvent) events.push(event.detail);
  });
  const answerReceipt = (reply: Parameters<Api["route"]>[1]) => {
    const [sent] = api.sent("POST", post);
    if (!sent) throw new Error("Nothing was sent");
    api.route(`GET ${receipts}${planOf(sent).plan.import_id}`, reply);
  };
  return { api, given, events, view, answerReceipt };
}

const press = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }));
const heading = (name: string) => screen.findByRole("heading", { name });

async function toStation() {
  await press(/Existing project/);
  await press(/Weather station/);
  await press("Save to project");
}

async function toNew(name: string) {
  await press(/New project/);
  fireEvent.input(await screen.findByLabelText("Project name"), { target: { value: name } });
  await press("Create and save");
}

test.each(["success", "lost reply", "refusal"] as const)("a converted copy records ancestry on %s", async (result) => {
  const endpoint = "/api/projects/library/p1/files";
  const receipt = { status: 201, body: { file_id: "new-3mf", revision_id: "new-first" } };
  const failure =
    result === "lost reply"
      ? { status: 201, body: { file_id: original.fileId, revision_id: original.revisionId } }
      : { status: 403, body: { error: "Source access was lost." } };
  const { api, view, events } = setUp(
    {
      [`GET ${endpoint}`]: {
        body: {
          files: [
            {
              id: original.fileId,
              file_name: original.fileName,
              kind: "mesh",
              model_id: "same-model",
              revisions: [
                {
                  id: original.revisionId,
                  file_name: original.fileName,
                  origin: "local_upload",
                  saved_by: "ada",
                  saved_at: "2026-12-31T12:00:00Z",
                  parent_revision_id: null,
                  derivation: null,
                  size: 3,
                  sha256: null,
                },
              ],
            },
          ],
        },
      },
      [`POST ${endpoint}`]: result === "success" ? receipt : failure,
    },
    { derivedFrom: original, extension: "3mf", name: "Bracket" },
  );
  await view.save();
  if (result === "refusal") {
    await screen.findByRole("alert");
    expect(events).toEqual([]);
    return;
  }
  if (result === "lost reply") {
    await screen.findByRole("alert");
    expect(events).toEqual([]);
    api.route(`POST ${endpoint}`, receipt);
    await view.save();
  }
  await waitFor(() => expect(events).toMatchObject([{ fileId: "new-3mf", revisionId: "new-first", revision: 1 }]));
  const [sent, retried] = api.sent("POST", endpoint);
  if (!(sent?.body instanceof FormData)) throw new Error("Expected upload");
  expect(sent.body.get("parent_revision_id")).toBeNull();
  expect(sent.body.get("model_id")).toBe("same-model");
  expect(JSON.parse(String(sent.body.get("derivation")))).toEqual({
    revision_ids: ["r0"],
    tool: "Prism3D Slicer",
    settings: null,
  });
  if (result === "lost reply") {
    if (!(retried?.body instanceof FormData)) throw new Error("Expected replay");
    expect(retried.body.get("save_id")).toBe(sent.body.get("save_id"));
    expect(await (retried.body.get("file") as File).text()).toBe("version 1");
  }
});

test("a device copy reviews its destination and omissions before the first write", async () => {
  const { api, events } = setUp(
    {},
    {
      extension: "3mf",
      name: "Bracket",
      noun: "file",
      deviceCopy: { originalName: "Bracket.stl", omitted: ["STL facet attributes"], blocked: false },
    },
  );
  await press(/New project/);
  fireEvent.input(await screen.findByLabelText("Project name"), { target: { value: " New fixture " } });
  await press("Review save");
  await heading("Save to New fixture?");
  expect(screen.getByText("STL facet attributes")).toBeTruthy();
  expect(screen.getByText("Original filename: Bracket.stl")).toBeTruthy();
  await press("Cancel");
  expect(events).toEqual(["cancel"]);
  expect(api.sent("POST", post)).toEqual([]);
});

test("an unsupported device document cannot publish even after a project choice", async () => {
  const { api } = setUp(
    {},
    {
      deviceCopy: { originalName: "Unknown.3mf", omitted: ["Opaque package entry"], blocked: true },
    },
  );
  await press(/Existing project/);
  await press(/Weather station/);
  await heading("Save to Weather station?");
  expect(screen.queryByRole("button", { name: "Save to project" })).toBeNull();
  await press("Back");
  await heading("Save to Library");
  expect(api.sent("POST", post)).toEqual([]);
});

test("it saves to a project the person can edit, after it says where", async () => {
  const { api, events, given } = setUp({ [`POST ${post}`]: (sent) => ({ status: 201, body: saved(sent, "p1") }) });
  const name = await screen.findByLabelText("Design name");
  expect(document.activeElement).toBe(name);
  fireEvent.input(name, { target: { value: " Case " } });
  await press(/Existing project/);
  expect(document.activeElement?.textContent).toBe("Choose an existing project");
  await screen.findByRole("button", { name: "Weather station 8 files · You can edit" });
  expect(screen.queryByRole("button", { name: /Not mine/ })).toBeNull();
  await press(/Weather station/);
  await heading("Save to Weather station?");
  expect(screen.getByText("Case.cad · 2 bodies")).toBeTruthy();
  expect(document.activeElement?.textContent).toBe("Save to project");
  expect(api.requests.some(({ method }) => method !== "GET")).toBe(false);
  await press("Save to project");
  await heading("Saving design…");
  await waitFor(() => expect(events).toHaveLength(1));
  const [sent] = api.sent("POST", post);
  if (!sent) throw new Error("Nothing was sent");
  const { plan, file } = planOf(sent);
  expect(plan).toMatchObject({
    storage_basis: "own_design",
    location_id: "workshop",
    destination: { type: "existing", project_id: "p1", generation: 4, location_revision: "l1" },
    entries: [{ target: { type: "project" } }],
  });
  expect([file.name, await file.text(), sent.headers.get(importScopeHeader)]).toEqual(["Case.cad", "version 1", "ada"]);
  expect(events).toEqual([
    {
      projectId: "p1",
      projectTitle: "Weather station",
      fileId: "f1",
      revisionId: "r1",
      revision: 1,
      fileName: "Case.cad",
      file: given[0] ?? new Blob(),
    },
  ]);
});

test("a new project is created with the save, in the default location", async () => {
  const { api, events } = setUp(
    { [`POST ${post}`]: (sent) => ({ status: 201, body: saved(sent, "p9") }) },
    { isOwnDesign: false },
  );
  await press(/New project/);
  await press("Create and save");
  expect(document.activeElement).toBe(await screen.findByLabelText("Project name"));
  fireEvent.input(screen.getByLabelText("Project name"), { target: { value: " Bench " } });
  await press("Create and save");
  await waitFor(() => expect(events).toMatchObject([{ projectId: "p9", projectTitle: "Bench" }]));
  const [sent] = api.sent("POST", post).map(planOf);
  const id = sent?.plan.entries[0].id;
  expect(sent?.plan).toMatchObject({
    location_id: "workshop",
    destination: { type: "new", initial_entry_id: id, title: "Bench" },
    entries: [{ target: { type: "initial_model" } }],
  });
  expect(sent?.plan).not.toHaveProperty("storage_basis");
});

test("the only location that is available is used, and without one nothing is sent", async () => {
  const destinations = "GET /api/projects/storage/destinations";
  const off = location("workshop", true, false);
  const { api, events } = setUp({
    [destinations]: stored(off, location("attic", false), location("shed", false)),
    [`POST ${post}`]: (sent) => ({ status: 201, body: saved(sent, "p9") }),
  });
  await toNew("Bench");
  await screen.findByText(/default storage location isn’t available/);
  expect(api.sent("POST", post)).toEqual([]);
  api.route(destinations, stored(off, location("attic", false)));
  await press("Try again");
  await waitFor(() => expect(events).toHaveLength(1));
  expect(api.sent("POST", post).map(planOf)[0]?.plan.location_id).toBe("attic");
});

test("a name that Library would refuse is asked for again", async () => {
  setUp({}, { name: "" });
  await press(/New project/);
  await screen.findByText("Enter a name.");
  const name = screen.getByLabelText("Design name");
  expect([name.getAttribute("aria-invalid"), document.activeElement === name]).toEqual(["true", true]);
  for (const wrong of ["a/b", "a:b", ".hidden"]) {
    fireEvent.input(name, { target: { value: wrong } });
    await screen.findByText(/A name can’t start with a dot/);
  }
  fireEvent.input(name, { target: { value: "Lid" } });
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  await press(/New project/);
  await heading("Name a new project");
});

test("Back and Cancel send nothing, and the next time it starts again", async () => {
  const { api, events } = setUp();
  await press(/Existing project/);
  await press("Back");
  await heading("Save to Library");
  await press(/Existing project/);
  await press(/Weather station/);
  await press("Cancel");
  await heading("Save to Library");
  expect(events).toEqual(["cancel"]);
  expect(api.requests.some(({ method }) => method !== "GET")).toBe(false);
});

test("a save whose answer is lost is found again, and not sent twice", async () => {
  const { api, events, answerReceipt } = setUp({
    [`POST ${post}`]: (sent) => {
      answerReceipt({ headers, body: saved(sent, "p1") });
      return Promise.reject(new TypeError("Lost"));
    },
  });
  await toStation();
  await waitFor(() => expect(events).toMatchObject([{ projectId: "p1", revisionId: "r1" }]));
  expect(api.sent("POST", post)).toHaveLength(1);
});

test("while nobody knows whether it was saved, it asks Library first and says which version is there", async () => {
  const lost = () => Promise.reject(new TypeError("Lost"));
  const { api, events, given, view, answerReceipt } = setUp({ [`POST ${post}`]: lost });
  await toStation();
  await screen.findByText(/The connection to Library was interrupted/);
  expect(document.activeElement?.textContent).toBe("Try again");
  await press("Keep editing");
  expect(events).toEqual(["cancel"]);
  // The page shows it again, and it still has that try to settle.
  view.remove();
  document.body.append(view);
  await press("Try again");
  await waitFor(() => expect(given).toHaveLength(2));
  await heading("Could not save");
  expect(api.sent("POST", post)).toHaveLength(1);
  answerReceipt({ headers, body: { project_id: "p1", entries: [] } });
  await press("Try again");
  await waitFor(() => expect(given).toHaveLength(3));
  await heading("Could not save");
  const [sent] = api.sent("POST", post);
  if (!sent) throw new Error("Nothing was sent");
  answerReceipt({ headers, body: saved(sent, "p1") });
  await press("Try again");
  await waitFor(() => expect(events).toHaveLength(2));
  expect(events[1]).toHaveProperty("file", given[0]);
  expect(api.sent("POST", post)).toHaveLength(1);
});

test("a save that loses access on the way is not lost, and is settled after signing in again", async () => {
  const { api, events, answerReceipt } = setUp({
    [`POST ${post}`]: (sent) => {
      answerReceipt({ headers, body: saved(sent, "p1") });
      api.runtime.setSession(null);
      return { status: 201, body: saved(sent, "p1") };
    },
  });
  await toStation();
  await heading("Could not save");
  api.runtime.setSession(user);
  await press("Try again");
  await waitFor(() => expect(events).toMatchObject([{ revisionId: "r1" }]));
  expect(api.sent("POST", post)).toHaveLength(1);
});

test("once Library says it has nothing, the newest version is sent under the same ID", async () => {
  let reply: "lost" | "saved" = "lost";
  const { api, events, given, answerReceipt } = setUp({
    [`POST ${post}`]: (sent) => {
      answerReceipt(missing);
      return reply === "lost" ? Promise.reject(new TypeError("Lost")) : { status: 201, body: saved(sent, "p1") };
    },
  });
  await toStation();
  await heading("Could not save");
  reply = "saved";
  await press("Try again");
  await waitFor(() => expect(events).toHaveLength(1));
  const sent = api.sent("POST", post).map(planOf);
  expect(new Set(sent.map(({ plan }) => plan.import_id)).size).toBe(1);
  expect(await Promise.all(sent.map(({ file }) => file.text()))).toEqual(["version 1", "version 2"]);
  expect(events[0]).toHaveProperty("file", given[1]);
});

test("what Library refuses is said as it says it, and another project can be chosen", async () => {
  const error = "This project changed. Try again.";
  const { events, answerReceipt } = setUp({
    [`POST ${post}`]: () => {
      answerReceipt(missing);
      return { status: 409, body: { error } };
    },
  });
  await toStation();
  await screen.findByText(`${error} Your design still has all your changes.`);
  await press("Keep editing");
  await heading("Save to Library");
  expect(events).toEqual(["cancel"]);
});

test("a project that is gone or can no longer be edited is not written to", async () => {
  const { api } = setUp({ [`${library}/p1`]: { body: { ...station, can_move: false } } });
  await toStation();
  await screen.findByText(/You can no longer edit this project/);
  api.route(`${library}/p1`, { status: 404 });
  await press("Try again");
  await screen.findByText(/This project is no longer available/);
  api.route(`${library}/p1`, { status: 503 });
  await press("Try again");
  await screen.findByText(/The connection to Library was interrupted/);
  expect(api.sent("POST", post)).toEqual([]);
});

test("a file that the page cannot give is not sent", async () => {
  const { api } = setUp({}, { give: async () => undefined });
  await toStation();
  await screen.findByText(/too large to save/);
  expect(api.sent("POST", post)).toEqual([]);
});

test("a list that fails can be tried again, and an empty one says so", async () => {
  const { api } = setUp({ [library]: { status: 503 } });
  await press(/Existing project/);
  await screen.findByText("Could not load the project list.");
  api.route(library, { headers, body: { storage_configured: true, projects: [] } });
  await press("Try again");
  await screen.findByText("There’s no project you can edit yet.");
});
