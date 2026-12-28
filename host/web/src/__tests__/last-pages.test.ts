import { afterEach, expect, test } from "bun:test";
import { LastPages } from "../release/last-pages";
import type { ReleaseManifest } from "../release-manifest";

const library = "/workspace/library";
const discover = "/workspace/discover";
const project = `${library}/projects/bracket?view=files#revision-first`;
const manifest: ReleaseManifest = {
  apps: [
    {
      id: "projects",
      apiBase: "/api/projects/",
      routes: [
        { path: library, element: "projects-page" },
        { path: `${library}/projects/{id}`, element: "projects-page" },
        { path: `${library}/import`, element: "projects-page", returns: false },
        { path: discover, element: "projects-page" },
      ],
      sidebar: [
        { path: library, label: "Shared label" },
        { path: discover, label: "Shared label" },
      ],
      elements: [],
      settingsSections: [],
    },
  ],
};

function destination(path: string) {
  const link = document.createElement("a");
  link.href = path;
  link.dataset["destination"] = "Shared label";
  return link;
}

const at = (path: string) => history.replaceState(null, "", path);
const href = (url: URL | undefined) => (url ? url.pathname + url.search + url.hash : undefined);

afterEach(() => at("/"));

test("destination returns use manifest paths, not display names", () => {
  const visits = new LastPages(manifest, new AbortController().signal, () => true);
  at(project);
  visits.remember();
  at(`${library}/import?source=listing`);
  visits.remember();
  at(`${discover}?view=web`);
  visits.remember();

  const link = destination(library);
  expect(href(visits.of(link, discover))).toBe(project);
  expect(href(visits.of(destination(discover), library))).toBe(`${discover}?view=web`);
  expect(visits.of(link, library)).toBeUndefined();
  delete link.dataset["destination"];
  expect(visits.of(link, discover)).toBeUndefined();
});

test("a visit under an unverified profile cannot recreate forgotten destination returns", () => {
  let admitted = true;
  const visits = new LastPages(manifest, new AbortController().signal, () => admitted);
  at(project);
  visits.remember();
  const link = destination(library);
  expect(href(visits.of(link, undefined))).toBe(project);

  visits.forget();
  admitted = false;
  visits.remember();
  admitted = true;
  expect(visits.of(link, undefined)).toBeUndefined();
});
