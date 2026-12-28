import { afterEach, expect, test } from "bun:test";
import { LIBRARY, navigateProjects, projectId, projectPath, referenceAddress, signInHref } from "../navigation";
import { RouteMemory, type Visit, visit } from "../route-memory";
import { cleanupProjectsFixture, projectsFixture } from "./fixture";

afterEach(cleanupProjectsFixture);

const page = (path: string, entry: string): Visit => ({ path, entry, arrived: true });

test.each(["/workspace", "/workspace/library"])(
  "each Library visit from %s retains its filter and trigger across a detail and Back",
  (path) => {
    const memory = new RouteMemory();
    const first = page(path, "initial");
    const detail = page("/workspace/library/projects/bracket", "1");
    const second = page(LIBRARY, "2");
    const clip = page("/workspace/library/projects/clip", "3");
    memory.filter = "Desk";
    memory.move(first, detail, 13, { trigger: detail.path, importContext: undefined });
    memory.move(detail, second, 0, { trigger: LIBRARY, importContext: undefined });
    expect(second.point).toEqual({ trigger: detail.path, top: 13, filter: "Desk" });
    memory.filter = "Cable";
    memory.move(second, clip, 7, { trigger: clip.path, importContext: undefined });
    memory.move(clip, second, 0);
    expect(second.point).toEqual({ trigger: clip.path, top: 7, filter: "Cable" });
    memory.move(second, detail, 0);
    memory.move(detail, first, 0);
    expect(first.point).toEqual({ trigger: detail.path, top: 13, filter: "Desk" });
  },
);

test("a scope change clears remembered Library choices and links; checking the same scope does not", () => {
  const memory = new RouteMemory();
  const workspace = page(referenceAddress, "one");
  const bookmark = { url: "https://models.example/listing", title: "Personal link" };
  const library = page(LIBRARY, "initial");
  memory.scope(library, "ada");
  memory.filter = "private filter";
  memory.layout = "list";
  memory.move(library, workspace, 40, { trigger: referenceAddress, importContext: { bookmark } });
  memory.scope(workspace, "ada");
  expect(workspace.importContext).toEqual({ bookmark });
  expect(memory.layout).toBe("list");
  memory.scope(workspace, "bob");
  expect(workspace.importContext).toBeUndefined();
  memory.move(workspace, library, 0);
  expect(library.point).toBeUndefined();
  expect(memory.filter).toBe("");
  expect(memory.layout).toBe("gallery");
});

test("the sign-in bookmark retains its encoded ID, query and fragment beneath ingress", () => {
  const prefix = "/api/hassio_ingress/test";
  const path = "/workspace/library/projects/part%2Fone%252Ftwo";
  const address = `${path}?from=direct#revision-one`;
  projectsFixture({}, { path: address, ingressPath: prefix });
  expect(projectPath(window.location.pathname)).toBe(path);
  expect(projectId(projectPath(window.location.pathname))).toBe("part/one%2Ftwo");
  const login = new URL(signInHref(), window.location.origin);
  expect(login.pathname).toBe(`${prefix}/login`);
  expect(login.searchParams.get("next")).toBe(address);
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
