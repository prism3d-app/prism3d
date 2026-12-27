import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { html, render } from "lit";
import { saysMissing } from "../../../../../../../shared/web/__tests__/missing";
import { cleanupProjectsFixture, projectsFixture } from "../../../screen/__tests__/fixture";
import { projectLink } from "../../../screen/navigation";
import { element } from "../page";

afterEach(cleanupProjectsFixture);

function fakeModule(tag: string) {
  const view = document.createElement("div");
  render(
    html`<h2>${tag}</h2>
    ${projectLink("/library/a-file", "Open saved project")}
    ${projectLink("/library", "Back to Library")}`,
    view,
  );
  return view;
}

test.each([
  ["/library", "projects-library", "Library"],
  ["/projects/library/import/", "projects-import-project", "Library"],
  ["/library/part%201", "projects-project-detail", "Library"],
  ["/projects/", "projects-discover", "Library"],
  ["/projects/discover", "projects-discover", "Library"],
  ["/projects/workspace", "projects-my-designs", "Workspace"],
  ["/workspace/uploads/abc", "projects-print-uploads", "Workspace"],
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
  expect(api.requests).toEqual([]);
});

test("layout resolves legacy links beneath Supervisor and keeps escape and unrecognized paths inert", async () => {
  const prefix = "/api/hassio_ingress/fixture";
  const api = projectsFixture(
    {},
    { path: "/projects/library", ingressPath: prefix, placeElement: async (_, tag) => fakeModule(tag) },
  );
  api.mount("projects-page", element);
  const link = await screen.findByRole("link", { name: "Open saved project" });
  expect(link.getAttribute("href")).toBe(`${prefix}/library/a-file`);
  fireEvent.click(link);
  await screen.findByRole("heading", { name: "projects-project-detail" });
  expect(window.location.pathname).toBe(`${prefix}/library/a-file`);
  window.history.replaceState(null, "", `${prefix}/library/deeper/unrecognized`);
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
  fireEvent.click(screen.getByRole("link", { name: "Discover" }));
  await screen.findByRole("heading", { name: "projects-discover" });
  library.resolve(fakeModule("projects-library"));
  await waitFor(() => expect(screen.getByRole("heading", { name: "projects-discover" })).toBeDefined());
  expect(screen.queryByRole("heading", { name: "projects-library" })).toBeNull();
});

test("a publication failure leaves navigation available without probing its API", async () => {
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
  expect(screen.getByRole("link", { name: "Discover" }).getAttribute("href")).toBe("/library/discover");
  expect(api.requests).toEqual([]);
});

test.each([
  ["/filament/spools", false, "projects-workspace"],
  ["/", false, "projects-workspace"],
  ["/", true, "projects-library"],
])("a move to %s with standalone %s shows %s", async (path, standalone, shown) => {
  const placed: string[] = [];
  const api = projectsFixture(
    {},
    {
      path: "/workspace",
      placeElement: async (_, tag) => {
        placed.push(tag);
        return fakeModule(tag);
      },
    },
  );
  api.mount("projects-page", element, { standalone });
  await screen.findByRole("heading", { name: "projects-my-designs" });
  const title = document.title;
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
  if (shown === "projects-library") {
    await screen.findByRole("heading", { name: shown });
    return;
  }
  expect(placed).toEqual(["projects-my-designs"]);
  expect(document.title).toBe(title);
});

test("a detached page resumes its screen at the same address and follows an address that changed meanwhile", async () => {
  const placements: string[] = [];
  const api = projectsFixture(
    {},
    {
      path: "/library",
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
  window.history.replaceState(null, "", "/workspace");
  parent?.append(page);
  await screen.findByRole("heading", { name: "projects-my-designs" });
  expect(placements).toEqual(["projects-library", "projects-my-designs"]);
});
