import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { html, render } from "lit";
import { saysMissing } from "../../../../../../../shared/web/__tests__/missing";
import { cleanupProjectsFixture, projectsFixture } from "../../../screen/__tests__/fixture";
import { DISCOVER, navigateProjects, projectLink, referenceAddress } from "../../../screen/navigation";
import { element } from "../page";

afterEach(cleanupProjectsFixture);

function fakeModule(tag: string) {
  const view = document.createElement("div");
  render(
    html`<h2>${tag}</h2>
    ${projectLink("/workspace/library/projects/a-file", "Open saved project")}
    ${projectLink("/workspace/library", "Back to Library")}`,
    view,
  );
  return view;
}

test.each([
  ["/workspace?from=direct#saved", "projects-library", "Library"],
  ["/workspace/library", "projects-library", "Library"],
  ["/workspace/library/import/", "projects-import-project", "Library"],
  ["/workspace/library/projects/part%2F1", "projects-project-detail", "Library"],
  ["/workspace/discover", "projects-discover", "Discover"],
  ["/workspace/uploads", "projects-print-uploads", "Print uploads"],
  ["/workspace/uploads/abc", "projects-print-uploads", "Print uploads"],
])("places exactly one own element for %s without loading its data", async (path, tag, destination) => {
  const placements: string[][] = [];
  const api = projectsFixture(
    {},
    {
      path,
      placeElement: async (owner, tag) => {
        placements.push([owner, tag]);
        return fakeModule(tag);
      },
    },
  );
  api.mount("projects-page", element, { standalone: true });
  await screen.findByRole("heading", { name: tag });
  expect(placements).toEqual([["projects", tag]]);
  expect(document.title).toBe(`${destination} · Projects`);
  expect(window.location.pathname + window.location.search + window.location.hash).toBe(path);
  expect(api.requests).toEqual([]);
});

test("Library no longer offers a separate personal list or Print uploads entry point", async () => {
  const api = projectsFixture({}, { placeElement: async (_, tag) => fakeModule(tag) });
  api.mount("projects-page", element);
  await screen.findByRole("heading", { name: "projects-library" });
  expect(screen.queryByRole("link", { name: "My Designs" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Print uploads" })).toBeNull();
});

test("a project round trip places Library with the selected view", async () => {
  const api = projectsFixture({}, { placeElement: async (_, tag) => fakeModule(tag) });
  api.mount("projects-page", element);
  const link = await screen.findByRole("link", { name: "Open saved project" });
  const view = {
    layout: "list",
    query: "bench",
    filters: { sort: "title", stage: "ready", priority: "high", status: "all" },
  };
  link.dispatchEvent(new CustomEvent("projects-library-view", { detail: view, bubbles: true }));
  fireEvent.click(link);
  await screen.findByRole("heading", { name: "projects-project-detail" });
  fireEvent.click(screen.getByRole("link", { name: "Back to Library" }));
  const returned = await screen.findByRole("heading", { name: "projects-library" });
  expect(returned.parentElement).toMatchObject({ view });
});

test("a changed profile resets the mounted Library view and its return link", async () => {
  const api = projectsFixture({}, { placeElement: async (_, tag) => fakeModule(tag) });
  api.mount("projects-page", element);
  const link = await screen.findByRole("link", { name: "Open saved project" });
  link.dispatchEvent(new CustomEvent("projects-scope", { detail: "ada", bubbles: true }));
  link.dispatchEvent(
    new CustomEvent("projects-library-view", {
      detail: {
        layout: "list",
        query: "bench",
        filters: { sort: "title", stage: "ready", priority: "high", status: "all" },
      },
      bubbles: true,
    }),
  );
  fireEvent.click(link);
  await screen.findByRole("heading", { name: "projects-project-detail" });
  fireEvent.click(screen.getByRole("link", { name: "Back to Library" }));
  const returned = await screen.findByRole("heading", { name: "projects-library" });
  returned.dispatchEvent(new CustomEvent("projects-scope", { detail: "bob", bubbles: true }));
  expect(returned.parentElement).toMatchObject({ view: { layout: "gallery", query: "" }, point: undefined });
});

test("a canonical Library link stays beneath Supervisor, and unknown Library paths show a missing project", async () => {
  const prefix = "/api/hassio_ingress/fixture";
  const api = projectsFixture(
    {},
    { path: "/workspace/library", ingressPath: prefix, placeElement: async (_, tag) => fakeModule(tag) },
  );
  api.mount("projects-page", element);
  const link = await screen.findByRole("link", { name: "Open saved project" });
  expect(link.getAttribute("href")).toBe(`${prefix}/workspace/library/projects/a-file`);
  fireEvent.click(link);
  await screen.findByRole("heading", { name: "projects-project-detail" });
  expect(window.location.pathname).toBe(`${prefix}/workspace/library/projects/a-file`);
  window.history.replaceState(null, "", `${prefix}/workspace/library/projects/a-file/unrecognized`);
  window.dispatchEvent(new PopStateEvent("popstate"));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("project_not_found");
  expect(saysMissing()).toBe(true);
  expect(api.requests).toEqual([]);
});

test("late placement for an old visit cannot overwrite the current owner screen", async () => {
  const library = Promise.withResolvers<HTMLElement>();
  const api = projectsFixture(
    {},
    { placeElement: async (_, tag) => (tag === "projects-library" ? library.promise : fakeModule(tag)) },
  );
  api.mount("projects-page", element);
  await screen.findByRole("status");
  navigateProjects(DISCOVER);
  await screen.findByRole("heading", { name: "projects-discover" });
  library.resolve(fakeModule("projects-library"));
  await waitFor(() => expect(screen.getByRole("heading", { name: "projects-discover" })).toBeDefined());
  expect(screen.queryByRole("heading", { name: "projects-library" })).toBeNull();
});

test.each([
  ["the original visit if the session is unchanged", true],
  ["a fresh visit if the session changed", false],
])("cancelling a Discover reference opens %s", async (_, sameSession) => {
  const address = `${DISCOVER}?from=bookmark`;
  const bookmark = { title: "Rail clip", url: "https://models.example/clip" };
  const trigger = `discover-card:${bookmark.url}`;
  const screenElement = document.createElement("div");
  const parked: { trigger: string; top: number }[] = [];
  let first = true;
  Object.assign(screenElement, {
    parkForReference(point: { trigger: string; top: number }) {
      parked.push(point);
      return () => sameSession;
    },
  });
  render(
    html`<h2>Discover fixture</h2>
      ${projectLink(referenceAddress, "Save a link only", { importContext: { bookmark }, returnKey: trigger })}`,
    screenElement,
  );
  const api = projectsFixture(
    {},
    {
      path: address,
      placeElement: async (_, tag) => {
        if (tag !== "projects-discover" || !first) return fakeModule(tag);
        first = false;
        return screenElement;
      },
    },
  );
  api.mount("projects-page", element);
  fireEvent.click(await screen.findByRole("link", { name: "Save a link only" }));
  const heading = await screen.findByRole("heading", { name: "projects-import-project" });
  expect(heading.parentElement).toMatchObject({ referenceReturn: address, context: { bookmark } });
  expect(screenElement.isConnected).toBe(false);
  expect(parked).toEqual([{ trigger, top: 0 }]);
  navigateProjects(address, true);
  await screen.findByRole("heading", { name: sameSession ? "Discover fixture" : "projects-discover" });
  expect(screenElement.isConnected).toBe(sameSession);
  expect(window.location.pathname + window.location.search).toBe(address);
});

test("a publication failure identifies the Library without probing its API", async () => {
  const api = projectsFixture(
    {},
    {
      placeElement: async () => {
        throw new Error("missing stylesheet");
      },
    },
  );
  api.mount("projects-page", element);
  await screen.findByRole("alert");
  expect(screen.getByRole("heading", { name: "Library", level: 1 })).toBeTruthy();
  expect(api.requests).toEqual([]);
});

test.each([
  ["/filament/spools", false, false],
  ["/workspace/cad", false, false],
  ["/workspace/slicer", false, false],
  ["/workspace/designs", false, false],
  ["/workspace/uploads/abc/unrecognized", false, false],
  ["/", false, false],
  ["/", true, true],
])("a move to %s with standalone=%s mounts Library=%s", async (path, standalone, library) => {
  const placed: string[] = [];
  const api = projectsFixture(
    {},
    {
      path: "/workspace/uploads",
      placeElement: async (_, tag) => {
        placed.push(tag);
        return fakeModule(tag);
      },
    },
  );
  api.mount("projects-page", element, { standalone });
  await screen.findByRole("heading", { name: "projects-print-uploads" });
  const title = document.title;
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
  if (library) {
    await screen.findByRole("heading", { name: "projects-library" });
    return;
  }
  expect(placed).toEqual(["projects-print-uploads"]);
  expect(document.title).toBe(title);
});

test("a detached page resumes its screen at the same address and follows an address that changed meanwhile", async () => {
  const placements: string[] = [];
  const api = projectsFixture(
    {},
    {
      path: "/workspace/library",
      placeElement: async (_, tag) => {
        placements.push(tag);
        return fakeModule(tag);
      },
    },
  );
  const page = api.mount("projects-page", element);
  const parent = page.parentElement;
  const heading = await screen.findByRole("heading", { name: "projects-library" });
  page.remove();
  parent?.append(page);
  expect(heading.isConnected).toBe(true);
  expect(placements).toEqual(["projects-library"]);
  page.remove();
  window.history.replaceState(null, "", "/workspace/discover");
  parent?.append(page);
  await screen.findByRole("heading", { name: "projects-discover" });
  expect(placements).toEqual(["projects-library", "projects-discover"]);
});
