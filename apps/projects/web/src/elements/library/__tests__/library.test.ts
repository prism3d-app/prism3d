import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { cleanupProjectsFixture, projectsFixture } from "../../../screen/__tests__/fixture";
import { element } from "../library";

afterEach(cleanupProjectsFixture);

const path = "/api/projects/library";
const bracket = {
  id: "proj-1",
  title: "Desk bracket",
  source_url: "https://models.example/listings/printable-42",
  creator: "Ada Workshop",
  license: "CC BY-SA",
  file_name: "desk-bracket.3mf",
  revision_id: "rev-1",
  location_id: "workshop",
  location_revision: "r1",
  location_name: "Workshop Library",
  can_move: false,
  organization: { stage: "ready", priority: "high", status: "completed" },
};
const clip = { ...bracket, id: "proj-2", title: "Cable clip", creator: null, license: null, source_url: null };
const list = (...projects: object[]) => ({ body: { storage_configured: true, projects } });

test("empty Library offers the existing import and does not read destinations or search settings", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list() });
  api.mount("projects-library", element);
  await screen.findByRole("heading", { name: "No saved projects yet" });
  expect(screen.getByRole("heading", { name: "Library", level: 1 })).toBeTruthy();
  expect(screen.queryByRole("navigation", { name: "Library" })).toBeNull();
  expect(screen.getByRole("link", { name: "Add to Library" }).getAttribute("href")).toBe("/workspace/library/import");
  expect(api.requests.map(({ path }) => path)).toEqual([path]);
});

test("returning to a filtered-out project puts focus on the Library heading", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list(clip) });
  const view = api.mount("projects-library", element, {
    arrived: true,
    point: { trigger: "/workspace/library/projects/proj-1", top: 120 },
  });
  const title = await screen.findByRole("heading", { name: "Library", level: 1 });
  await screen.findByRole("link", { name: clip.title });
  await view.updateComplete;
  expect(document.activeElement).toBe(title);
});

test("saved metadata remains visible when storage is not configured", async () => {
  const api = projectsFixture({ [`GET ${path}`]: { body: { storage_configured: false, projects: [bracket] } } });
  api.mount("projects-library", element);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("no_storage_location");
  expect(screen.getByRole("link", { name: "Set up Library" }).getAttribute("href")).toBe(
    "/help/projects/storage-locations",
  );
  expect(screen.getByRole("link", { name: bracket.title }).getAttribute("href")).toBe(
    "/workspace/library/projects/proj-1",
  );
  expect(screen.queryByRole("link", { name: "Add to Library" })).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
});

test("Library does not place revision-policy controls or request Settings resources", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list({ ...bracket, can_move: true }) });
  api.mount("projects-library", element);
  await screen.findByRole("link", { name: bracket.title });
  expect(screen.queryByRole("button", { name: "Revision policies" })).toBeNull();
  expect(api.requests.map(({ path }) => path)).toEqual([path]);
});

test("a failed Library read can recover and isn't mistaken for an empty Library", async () => {
  const api = projectsFixture({ [`GET ${path}`]: { status: 503 } });
  api.mount("projects-library", element);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("load_failed");
  expect(screen.queryByRole("heading", { name: "No saved projects yet" })).toBeNull();
  api.route(`GET ${path}`, list(bracket));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await screen.findByRole("link", { name: bracket.title })).getAttribute("href")).toBe(
    "/workspace/library/projects/proj-1",
  );
});

test("a failed refresh retains the saved rows but a profile refusal hides them", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list(bracket) });
  const view = api.mount("projects-library", element);
  await screen.findByRole("link", { name: bracket.title });
  api.route(`GET ${path}`, { status: 503 });
  view.remove();
  api.mount("projects-library", element);
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("refresh_failed");
  expect(screen.getByRole("link", { name: bracket.title }).getAttribute("href")).toBe(
    "/workspace/library/projects/proj-1",
  );
  api.route(`GET ${path}`, { status: 401 });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect((await screen.findByRole("link", { name: "Sign in" })).getAttribute("href")).toBe(
    "/login?next=%2Fworkspace%2Flibrary",
  );
  expect(screen.queryByRole("link", { name: bracket.title })).toBeNull();
});

test("Library searches title, creator, license and source, and clearing returns focus to the filter", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list(bracket, clip) });
  api.mount("projects-library", element);
  const input = await screen.findByRole("searchbox", { name: "Search projects" });
  for (const value of ["DESK", "ada workshop", "cc by-sa", "printable-42"]) {
    fireEvent.input(input, { target: { value } });
    await waitFor(() => expect(screen.queryByRole("link", { name: clip.title })).toBeNull());
    expect(screen.getByRole("link", { name: bracket.title }).getAttribute("href")).toBe(
      "/workspace/library/projects/proj-1",
    );
  }
  fireEvent.input(input, { target: { value: "no such project" } });
  await screen.findByRole("button", { name: "Show all 2 projects" });
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  expect((await screen.findByRole("link", { name: clip.title })).getAttribute("href")).toBe(
    "/workspace/library/projects/proj-2",
  );
  expect(document.activeElement).toBe(input);
});

test("Gallery and List keep the same searched projects, credit, files and destination", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list({ ...bracket, file_count: 2 }, clip) });
  api.mount("projects-library", element);
  const view = await screen.findByRole("group", { name: "Library view" });
  const gallery = within(view).getByRole("button", { name: "Gallery", pressed: true });
  const compact = within(view).getByRole("button", { name: "List", pressed: false });
  const query = screen.getByRole("searchbox");
  fireEvent.input(query, { target: { value: "desk" } });
  await waitFor(() => expect(screen.getAllByRole("listitem")).toHaveLength(1));
  const result = screen.getByRole("link", { name: bracket.title });
  fireEvent.click(compact);
  await waitFor(() => expect(compact.getAttribute("aria-pressed")).toBe("true"));
  expect(gallery.getAttribute("aria-pressed")).toBe("false");
  expect((query as HTMLInputElement).value).toBe("desk");
  expect(screen.getByRole("link", { name: bracket.title })).toBe(result);
  expect(result.getAttribute("href")).toBe("/workspace/library/projects/proj-1");
  expect(within(result).getByText(/Ada Workshop · CC BY-SA/)).toBeTruthy();
  expect(within(result).getByText(/^2 files/)).toBeTruthy();
  expect(within(result).getByText("Ready", { exact: true })).toBeTruthy();
  expect(within(result).getByText("High", { exact: true })).toBeTruthy();
  expect(within(result).getByText("Complete", { exact: true })).toBeTruthy();
  expect(api.requests.map(({ path }) => path)).toEqual([path]);
});

test("filter changes preview their count until applied, and clearing search keeps applied filters", async () => {
  const api = projectsFixture({
    [`GET ${path}`]: list(bracket, { ...clip, organization: { stage: null, priority: "normal", status: "active" } }),
  });
  api.mount("projects-library", element);
  const toggle = await screen.findByRole("button", { name: "Sort & filter" });
  fireEvent.click(toggle);
  const panel = within(await screen.findByRole("region", { name: "Sort & filter" }));
  const stage = panel.getByRole("combobox", { name: "Stage" });
  const search = screen.getByRole("searchbox", { name: "Search projects" });
  fireEvent.change(stage, { target: { value: "unset" } });
  await panel.findByRole("button", { name: "Show 1 project" });
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(panel.getByRole("button", { name: "Show 1 project" }));
  await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(toggle);
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.queryByRole("link", { name: bracket.title })).toBeNull();
  fireEvent.input(search, { target: { value: "Desk" } });
  await screen.findByRole("button", { name: "Show all 2 projects" });
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  await screen.findByRole("link", { name: clip.title });
  expect(screen.queryByRole("link", { name: bracket.title })).toBeNull();
  expect(document.activeElement).toBe(search);
  fireEvent.input(search, { target: { value: "no such project" } });
  fireEvent.click(await screen.findByRole("button", { name: "Show all 2 projects" }));
  await screen.findByRole("link", { name: bracket.title });
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(document.activeElement).toBe(search);
});

test("Escape discards draft sorting and restores focus to Sort & filter", async () => {
  const api = projectsFixture({ [`GET ${path}`]: list(bracket, clip) });
  api.mount("projects-library", element);
  const toggle = await screen.findByRole("button", { name: "Sort & filter" });
  fireEvent.click(toggle);
  const panel = within(await screen.findByRole("region", { name: "Sort & filter" }));
  fireEvent.change(panel.getByRole("combobox", { name: "Sort" }), { target: { value: "title" } });
  fireEvent.click(panel.getByRole("button", { name: "Clear filters" }));
  fireEvent.keyDown(panel.getByRole("combobox", { name: "Stage" }), { key: "Escape" });
  await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));
  expect(document.activeElement).toBe(toggle);
  fireEvent.click(toggle);
  const reopened = within(await screen.findByRole("region", { name: "Sort & filter" }));
  expect(reopened.getByRole("combobox", { name: "Sort" })).toHaveProperty("value", "recent");
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute("aria-expanded")).toBe("false"));
});

test("a verified profile change withdraws the previous Library view and draft", async () => {
  const api = projectsFixture({
    [`GET ${path}`]: { ...list(bracket, clip), headers: { "X-Prism3D-Import-Scope": "ada" } },
  });
  const view = api.mount("projects-library", element);
  const toggle = await screen.findByRole("button", { name: "Sort & filter" });
  fireEvent.input(screen.getByRole("searchbox"), { target: { value: "Ada" } });
  fireEvent.click(screen.getByRole("button", { name: "List" }));
  fireEvent.click(toggle);
  await view.updateComplete;
  expect(view.view).toMatchObject({ query: "Ada", layout: "list" });
  expect(screen.queryByRole("link", { name: clip.title })).toBeNull();
  api.route(`GET ${path}`, { ...list(clip), headers: { "X-Prism3D-Import-Scope": "bob" } });
  api.runtime.setSession({ epoch: 2, access: { role: "member", profile: "bob", version: 1, printer_ids: null } });
  await waitFor(() => expect(view.view).toMatchObject({ query: "", layout: "gallery" }));
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "");
  expect(screen.getByRole("link", { name: clip.title }).getAttribute("href")).toBe(
    "/workspace/library/projects/proj-2",
  );
  expect(screen.queryByRole("region", { name: "Sort & filter" })).toBeNull();
  expect(screen.getByRole("button", { name: "Gallery", pressed: true })).toBeTruthy();
});

test("fileless projects use Idea and Saved link artwork even if supplied a remote thumbnail", async () => {
  const idea = { ...clip, kind: null, revision_id: null, file_name: null, file_count: 0 };
  const bookmark = {
    ...idea,
    id: "saved-link",
    title: "Saved hinge",
    source_url: bracket.source_url,
    discovery: { thumbnail_url: "https://imgs.search.brave.com/cover" },
  };
  const api = projectsFixture({ [`GET ${path}`]: list(idea, bookmark, bracket) });
  const view = api.mount("projects-library", element);
  const link = await screen.findByRole("link", { name: bookmark.title });
  expect(link.getAttribute("href")).toBe("/workspace/library/projects/saved-link");
  const artwork = { selector: ".projects-library-placeholder-label" };
  expect(within(link).getByText("Saved link", artwork)).toBeTruthy();
  expect(within(link).getByText(/^No files/)).toBeTruthy();
  expect(within(screen.getByRole("link", { name: idea.title })).getByText("Idea", artwork)).toBeTruthy();
  expect(within(screen.getByRole("link", { name: bracket.title })).getByText("No preview", artwork)).toBeTruthy();
  expect(view.querySelector("img")).toBeNull();
});

test("cover fallback is trusted and uses the runtime's prefixed API for the saved cover", async () => {
  const prefix = "/api/hassio_ingress/fixture";
  const saved = {
    ...bracket,
    details: { has_cover: true },
    discovery: {
      thumbnail_url: "https://imgs.search.brave.com/cover",
    },
  };
  const api = projectsFixture({ [`GET ${prefix}${path}`]: list(saved) }, { ingressPath: prefix });
  const view = api.mount("projects-library", element);
  const image = await waitFor(() => {
    const img = view.querySelector("img");
    if (!img) throw new Error("Missing Library cover");
    return img;
  });
  expect(image.getAttribute("src")).toBe(`${prefix}${path}/proj-1/cover`);
  expect(image.getAttribute("referrerpolicy")).toBe("no-referrer");
  fireEvent.error(image);
  await waitFor(() => expect(image.getAttribute("src")).toBe(saved.discovery.thumbnail_url));
  fireEvent.error(image);
  await waitFor(() => expect(view.querySelector("img")).toBeNull());
  expect(screen.getByText("No preview")).toBeTruthy();
});

test("a missing owner and a signed-out profile make no request", async () => {
  const absent = projectsFixture({}, { installed: false });
  const first = absent.mount("projects-library", element);
  await screen.findByRole("alert");
  expect(absent.requests).toEqual([]);
  first.remove();
  const anonymous = projectsFixture({}, { session: null });
  anonymous.mount("projects-library", element);
  await screen.findByRole("link", { name: "Sign in" });
  expect(anonymous.requests).toEqual([]);
});
