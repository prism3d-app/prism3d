import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import {
  choose,
  file,
  grouped,
  headers,
  knownSaveId,
  library,
  listing,
  value,
  withSaveIdEntropy,
} from "../../../intake/__tests__/fixtures";
import { cleanupProjectsFixture } from "../../../screen/__tests__/fixture";
import { libraryResource } from "../../../screen/library";
import { open } from "./fixture";

const start = `${library}/start`;

afterEach(cleanupProjectsFixture);

test("cancel an idea draft without writing a project", async () => {
  const api = open();
  const idea = await screen.findByRole("button", { name: "Write an idea" });
  fireEvent.click(idea);
  await screen.findByLabelText("Project title");
  value("Project title", "Discarded bracket");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Write an idea" })));
  fireEvent.click(screen.getByRole("button", { name: "Write an idea" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Project title")).value).toBe("");
  expect(api.sent("POST", start)).toHaveLength(0);
  expect(api.sent("POST", grouped)).toHaveLength(0);
});

test("retry an unconfirmed link with the same project intent and no file transfer", async () => {
  const api = open({ [`POST ${start}`]: { status: 503 } });
  fireEvent.click(await screen.findByRole("button", { name: "Save a link only" }));
  await screen.findByRole("combobox", { name: "Save to" });
  const form = screen.getByRole("form", { name: "Save a link" });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save to Library" });
  value("Web address", "https://name:secret@example.test/reference");
  await waitFor(() => expect(save.disabled).toBe(true));
  value("Web address", "https://example.test/reference#variant");
  value("Creator", "Aster");
  value("License", "CC BY 4.0");
  await waitFor(() => expect(save.disabled).toBe(false));
  withSaveIdEntropy(() => fireEvent.submit(form));

  const retry = await screen.findByRole<HTMLButtonElement>("button", { name: "Retry save" });
  await waitFor(() => expect(retry.disabled).toBe(false));
  const [first] = api.sent("POST", start);
  expect(first?.headers.get("X-Prism3D-Mutation")).toBe("1");
  expect(first?.headers.get("X-Prism3D-Import-Scope")).toBe(headers["X-Prism3D-Import-Scope"]);
  expect(first?.body).toEqual({
    start_id: knownSaveId,
    location_id: "workshop",
    title: "",
    source_url: "https://example.test/reference#variant",
    creator: "Aster",
    license: "CC BY 4.0",
  });
  expect(screen.getByLabelText<HTMLInputElement>("Web address").disabled).toBe(true);
  api.route(`POST ${start}`, { body: { project_id: "reference" } });
  fireEvent.submit(screen.getByRole("form", { name: "Save a link" }));
  await waitFor(() => expect(api.sent("POST", start).map(({ body }) => body)).toEqual([first?.body, first?.body]));
  await waitFor(() => expect(window.location.pathname).toBe("/workspace/library/projects/reference"));
  expect(api.sent("POST", grouped)).toHaveLength(0);
});

test("a Discover reference carries its title and link only in memory, and cancelling returns to Discover", async () => {
  const api = open({}, "/workspace/library/import?source=reference");
  expect((await screen.findByLabelText<HTMLInputElement>("Web address")).value).toBe(listing.url);
  expect(screen.getByLabelText<HTMLInputElement>("Project title").value).toBe(listing.title);
  expect(window.location.search).toBe("?source=reference");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(window.location.pathname).toBe("/workspace/discover");
  expect(api.sent("POST", start)).toHaveLength(0);
});

test("a long Discover title preserves a full Unicode character at the title limit", async () => {
  const title = `${"a".repeat(159)}🧰`;
  const api = open(
    { [`POST ${start}`]: { status: 201, body: { project_id: "reference" } } },
    "/workspace/library/import?source=reference",
    { ...listing, title: `${title} extra` },
  );
  const save = await screen.findByRole<HTMLButtonElement>("button", { name: "Save to Library" });
  await waitFor(() => expect(save.disabled).toBe(false));
  expect(screen.getByLabelText<HTMLInputElement>("Project title").value).toBe(title);
  fireEvent.submit(screen.getByRole("form", { name: "Save a link" }));
  await waitFor(() => expect(window.location.pathname).toBe("/workspace/library/projects/reference"));
  expect(api.sent("POST", start)[0]?.body).toMatchObject({ title });
});

test("a refreshed import scope withdraws an editing draft without a runtime session change", async () => {
  const api = open({ [`POST ${start}`]: { status: 201, body: { project_id: "idea" } } });
  fireEvent.click(await screen.findByRole("button", { name: "Write an idea" }));
  await screen.findByRole("combobox", { name: "Save to" });
  value("Project title", "Previous profile's draft");
  const staleForm = screen.getByRole("form", { name: "Write an idea" });
  const session = api.runtime.session;
  const resource = libraryResource();
  api.route(`GET ${library}`, {
    headers: { "X-Prism3D-Import-Scope": "next-profile" },
    body: { storage_configured: true, projects: [] },
  });
  await api.runtime.mutate(
    {
      owner: resource.owner,
      record: () => resource.key,
      write: async () => undefined,
      effects: (_, __, cache) => cache.invalidate(resource.key),
    },
    undefined,
  );
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("profile_changed");
  expect(api.runtime.session).toBe(session);
  expect(screen.queryByLabelText("Project title")).toBeNull();
  fireEvent.submit(staleForm);
  expect(api.sent("POST", start)).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Write an idea" }));
  expect((await screen.findByLabelText<HTMLInputElement>("Project title")).value).toBe("");
  value("Project title", "A new idea");
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save to Library" });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.submit(screen.getByRole("form", { name: "Write an idea" }));
  await waitFor(() => expect(window.location.pathname).toBe("/workspace/library/projects/idea"));
  expect(
    api.sent("POST", start).map(({ body, headers }) => ({
      body,
      scope: headers.get("X-Prism3D-Import-Scope"),
    })),
  ).toMatchObject([{ body: { title: "A new idea" }, scope: "next-profile" }]);
});

test("a refused create is editable and can be corrected before the next attempt", async () => {
  const api = open({ [`POST ${start}`]: { status: 422, body: { error: "Choose different details." } } });
  fireEvent.click(await screen.findByRole("button", { name: "Write an idea" }));
  await screen.findByRole("combobox", { name: "Save to" });
  value("Project title", "Bench bracket");
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save to Library" });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.submit(screen.getByRole("form", { name: "Write an idea" }));
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("start_failed");
  expect(screen.getByLabelText<HTMLInputElement>("Project title").disabled).toBe(false);
  value("Project title", "Bench feet");
  api.route(`POST ${start}`, { status: 201, body: { project_id: "idea" } });
  await waitFor(() => expect(save.disabled).toBe(false));
  fireEvent.submit(screen.getByRole("form", { name: "Write an idea" }));
  await waitFor(() => expect(window.location.pathname).toBe("/workspace/library/projects/idea"));
  expect(api.sent("POST", start).map(({ body }) => body)).toMatchObject([
    { title: "Bench bracket" },
    { title: "Bench feet" },
  ]);
});

test("attachment review cannot be redirected to a new project; cancel returns to the same project", async () => {
  const api = open({}, "/workspace/library/import?project=bracket");
  await screen.findByLabelText("Choose files");
  choose("Choose files", file("clip.step"));
  const save = await screen.findByRole<HTMLButtonElement>("button", { name: "Save to Library" });
  await waitFor(() => expect(save.disabled).toBe(false));
  expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
  expect(api.sent("POST", grouped)).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(window.location.pathname).toBe("/workspace/library/projects/bracket");
  expect(api.sent("POST", grouped)).toHaveLength(0);
});

test("a missing attach target never offers the new-project chooser", async () => {
  const api = open({}, "/workspace/library/import?project=missing");
  expect((await screen.findByRole("alert")).getAttribute("data-error")).toBe("destination_unavailable");
  expect(screen.queryByLabelText("Choose files")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Back to Library" }));
  expect(window.location.pathname).toBe("/workspace/library");
  expect(api.sent("POST", grouped)).toHaveLength(0);
});
