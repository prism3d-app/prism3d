import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { job, offer, open, resetServerSlice, sliced } from "./server-slice-fixture";

afterEach(resetServerSlice);

const library = "/workshop/api/projects/library";
const project = "c5eb29f3-5414-4965-a42f-3fdce4809550";
const source = "5e7d6515-14e4-41db-a136-7cc7df4d3c49";
const result = "8518b557-52cb-41c9-87f8-b396f6c27faf";
const save = "/workshop/api/slicer/results/save-device";
const action = "Save to Library…";

async function ready() {
  const { http, submit, uploadReply } = await open([offer], undefined, true);
  const address = await submit();
  uploadReply.resolve(job(address, sliced()));
  const button = await screen.findByRole("button", { name: action });
  const receipt = {
    project_id: project,
    source_revision_id: source,
    revisions: [{ job: address.id, plate: address.plate, revision_id: result }],
  };
  return { http, button, save, address, receipt };
}

function chooser(button: HTMLElement) {
  fireEvent.click(button);
  return within(screen.getByRole("dialog", { name: "Save to Library" }));
}

type Chooser = ReturnType<typeof chooser>;
const click = (dialog: Chooser, name: string | RegExp) => fireEvent.click(dialog.getByRole("button", { name }));

function nameProject(dialog: Chooser, name: string) {
  click(dialog, /New project/);
  const input = dialog.getByRole("textbox", { name: "Project name" });
  fireEvent.input(input, { target: { value: name } });
  const form = input.closest("form");
  if (!form) throw new Error("Missing project name form");
  fireEvent.submit(form);
}

function sent(body: unknown) {
  if (!(body instanceof FormData)) throw new Error("The paired save needs multipart");
  const plan = body.get("plan");
  const file = body.get("source");
  if (typeof plan !== "string" || !(file instanceof File)) throw new Error("Missing plan or source file");
  expect([...body.keys()]).toEqual(["plan", "source"]);
  return { plan: JSON.parse(plan), file };
}

test("choosing then canceling a new project does not create it or upload the source", async () => {
  const { http, button, save } = await ready();
  const dialog = chooser(button);
  nameProject(dialog, "First bench");
  expect(dialog.getByRole("heading", { name: "Save to First bench?" })).toBeInstanceOf(HTMLElement);
  click(dialog, "Cancel");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(button);
  expect(http.sent("POST", save)).toHaveLength(0);
  expect(http.sent("GET", library)).toHaveLength(0);
  expect(screen.getByRole("link", { name: "Download" })).toBeInstanceOf(HTMLElement);
});

test("an existing-project save sends only the immutable source and links to the exact result", async () => {
  const { http, button, save, address, receipt } = await ready();
  http.route(`GET ${library}`, {
    body: {
      projects: [
        { id: project, title: "Bench", can_move: true },
        { id: source, title: "Read only", can_move: false },
      ],
    },
  });
  http.route(`POST ${save}`, { body: receipt });
  const dialog = chooser(button);
  click(dialog, /Existing project/);
  const bench = await dialog.findByRole("button", { name: /Bench/ });
  expect(dialog.queryByRole("button", { name: /Read only/ })).toBeNull();
  fireEvent.click(bench);
  expect(http.sent("POST", save)).toHaveLength(0);
  click(dialog, "Save to Library");
  const link = await dialog.findByRole("link", { name: "Open in Library" });
  expect(link.getAttribute("href")).toBe(`/workspace/library/projects/${project}#revision-${result}`);
  const [request] = http.sent("POST", save);
  const { plan, file } = sent(request?.body);
  expect(plan).toEqual({
    destination: { type: "existing", project_id: project },
    items: [{ job: address.id, plate: address.plate, number: 1, name: "Enclosure · Plate 01" }],
    save_id: expect.any(String),
  });
  expect(file.name).toBe("Enclosure.3mf");
  expect(await file.text()).toBe("original multi-plate model");
  expect(request?.headers.get("x-prism3d-upload")).toBe("1");
});

test("a malformed receipt keeps the selected new project and retries the same paired save", async () => {
  const { http, button, save, receipt } = await ready();
  http.route(`POST ${save}`, { body: { ...receipt, revisions: [{ ...receipt.revisions[0], revision_id: source }] } });
  let dialog = chooser(button);
  nameProject(dialog, "New bench");
  click(dialog, "Save to Library");
  const error = await dialog.findByRole("alert");
  expect(error.getAttribute("data-error")).toBe("lost_reply");
  expect(dialog.queryByRole("button", { name: "Choose another project" })).toBeNull();
  click(dialog, "Cancel");
  dialog = chooser(button);
  expect(dialog.queryByRole("button", { name: /New project/ })).toBeNull();
  http.route(`POST ${save}`, { body: receipt });
  click(dialog, "Try again");
  await dialog.findByRole("link", { name: "Open in Library" });
  const [one, two] = http.sent("POST", save);
  expect(sent(one?.body).plan).toEqual(sent(two?.body).plan);
  expect(sent(two?.body).plan.destination).toEqual({ type: "new", title: "New bench" });
});

test("a definite refusal lets the user pick another project without reusing the rejected intent", async () => {
  const { http, button, save, receipt } = await ready();
  http.route(`POST ${save}`, { status: 403, body: { code: "forbidden" } });
  const dialog = chooser(button);
  nameProject(dialog, "Rejected");
  click(dialog, "Save to Library");
  expect((await dialog.findByRole("alert")).getAttribute("data-error")).toBe("forbidden");
  click(dialog, "Choose another project");
  nameProject(dialog, "Available");
  http.route(`POST ${save}`, { body: receipt });
  click(dialog, "Save to Library");
  await waitFor(() => expect(http.sent("POST", save)).toHaveLength(2));
  const [one, two] = http.sent("POST", save);
  expect(sent(one?.body).plan.save_id).not.toBe(sent(two?.body).plan.save_id);
  await dialog.findByRole("link", { name: "Open in Library" });
});

test("a failed project read can recover to an empty editable list and go back without a write", async () => {
  const { http, button, save } = await ready();
  http.route(`GET ${library}`, { body: { projects: null } });
  const dialog = chooser(button);
  click(dialog, /Existing project/);
  await dialog.findByRole("alert");
  http.route(`GET ${library}`, { body: { projects: [] } });
  click(dialog, "Try again");
  await waitFor(() => expect(dialog.queryByRole("alert")).toBeNull());
  click(dialog, "Back");
  expect(dialog.getByRole("button", { name: /New project/ })).toBeInstanceOf(HTMLElement);
  expect(http.sent("POST", save)).toHaveLength(0);
});
