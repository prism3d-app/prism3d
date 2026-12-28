import { afterEach, expect, test } from "bun:test";
import { defaultLibraryView, type LibraryView } from "../library-view";
import {
  DISCOVER,
  LIBRARY,
  navigateProjects,
  projectId,
  projectPath,
  referenceAddress,
  signInHref,
} from "../navigation";
import { RouteMemory, type Visit, visit } from "../route-memory";
import { cleanupProjectsFixture, projectsFixture } from "./fixture";

afterEach(cleanupProjectsFixture);

const page = (path: string, entry: string): Visit => ({ path, address: path, entry, arrived: true });

test.each(["/workspace", "/workspace/library"])(
  "each Library visit from %s retains its view and trigger across a detail and Back",
  (path) => {
    const memory = new RouteMemory();
    const first = page(path, "initial");
    const detail = page("/workspace/library/projects/bracket", "1");
    const second = page(LIBRARY, "2");
    const clip = page("/workspace/library/projects/clip", "3");
    const desk: LibraryView = {
      query: "Desk",
      layout: "list",
      filters: { sort: "title", stage: "ready", priority: "high", status: "active" },
    };
    const cable: LibraryView = { ...defaultLibraryView, query: "Cable" };
    memory.view = desk;
    memory.move(first, detail, 13, { trigger: detail.path, importContext: undefined });
    memory.move(detail, second, 0, { trigger: LIBRARY, importContext: undefined });
    expect(second.point).toMatchObject({ trigger: detail.path, top: 13 });
    expect(memory.view).toEqual(desk);
    memory.view = cable;
    memory.move(second, clip, 7, { trigger: clip.path, importContext: undefined });
    memory.move(clip, second, 0);
    expect(second.point).toMatchObject({ trigger: clip.path, top: 7 });
    expect(memory.view).toEqual(cable);
    memory.move(second, detail, 0);
    memory.move(detail, first, 0);
    expect(first.point).toMatchObject({ trigger: detail.path, top: 13 });
    expect(memory.view).toEqual(desk);
  },
);

test("a scope change clears remembered Library choices and links; checking the same scope does not", () => {
  const memory = new RouteMemory();
  const workspace = page(referenceAddress, "one");
  const bookmark = { url: "https://models.example/listing", title: "Personal link" };
  const library = page(LIBRARY, "initial");
  memory.scope(library, "ada");
  const privateView: LibraryView = {
    query: "private filter",
    layout: "list",
    filters: { sort: "title", stage: "design", priority: "high", status: "active" },
  };
  memory.view = privateView;
  memory.move(library, workspace, 40, { trigger: referenceAddress, importContext: { bookmark } });
  memory.scope(workspace, "ada");
  expect(workspace.importContext).toEqual({ bookmark });
  expect(memory.view.layout).toBe("list");
  memory.scope(workspace, "bob");
  expect(workspace.importContext).toBeUndefined();
  memory.move(workspace, library, 0);
  expect(library.point).toBeUndefined();
  expect(memory).toMatchObject({ view: defaultLibraryView });
});

test("Discover does not inherit a Library return point or pass it to a new import", () => {
  const memory = new RouteMemory();
  const library = page(LIBRARY, "initial");
  const discover = page(DISCOVER, "discover");
  const intake = page(referenceAddress, "intake");
  const view: LibraryView = { ...defaultLibraryView, query: "Clip", layout: "list" };
  memory.view = view;
  memory.move(library, discover, 120, { trigger: "empty-discover", importContext: undefined });
  expect(discover.point).toBeUndefined();
  memory.move(discover, intake, 50, { trigger: referenceAddress, importContext: undefined });
  expect(intake.point).toBeUndefined();
  memory.move(intake, discover, 0);
  memory.move(discover, library, 0);
  expect(library.point).toMatchObject({ trigger: "empty-discover", top: 120 });
  expect(memory.view).toEqual(view);
});

test("the sign-in bookmark retains its encoded ID and query but not the fragment beneath ingress", () => {
  const prefix = "/api/hassio_ingress/test";
  const path = "/workspace/library/projects/part%2Fone%252Ftwo";
  const address = `${path}?from=direct#revision-one`;
  projectsFixture({}, { path: address, ingressPath: prefix });
  expect(projectPath(window.location.pathname)).toBe(path);
  expect(projectId(projectPath(window.location.pathname))).toBe("part/one%2Ftwo");
  const login = new URL(signInHref(), window.location.origin);
  expect(login.pathname).toBe(`${prefix}/login`);
  expect(login.searchParams.get("next")).toBe(`${path}?from=direct`);
});

test("a detail address with invalid percent encoding does not identify a project", () => {
  expect(projectId("/workspace/library/projects/%xyz")).toBeNull();
});

test("the Discover reference handoff stores only an opaque ID in history", () => {
  const prefix = "/api/hassio_ingress/test";
  projectsFixture({}, { ingressPath: prefix });
  navigateProjects(referenceAddress, true, { bookmark: { url: "https://models.example/", title: "My link" } });
  expect(window.location.pathname + window.location.search).toBe(`${prefix}${referenceAddress}`);
  expect(Object.keys(window.history.state)).toEqual(["projectEntry"]);
  expect(visit(document, true).entry).toBe(window.history.state.projectEntry);
});
