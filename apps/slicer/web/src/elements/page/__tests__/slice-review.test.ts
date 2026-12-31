import { afterEach, expect, test } from "bun:test";
import type { SavedRevision } from "@prism3d/shared/library";
import { BrowserRuntime } from "@prism3d/shared/runtime";
import { fireEvent, screen, waitFor, within } from "@testing-library/dom";
import { fakeApi, resetFakeApi } from "../../../../../../../shared/web/__tests__/fake-api";
import type { SliceSaveTarget } from "../../../server/save";
import { ServerSlice } from "../../../server/slice";
import { SaveSliceDialog } from "../save-slice-dialog";
import { offer, sha256, toolpath } from "./server-slice-fixture";

const source: SavedRevision = {
  projectId: "770e5ea6-f51a-45df-94e7-5e338cb858b2",
  projectTitle: "Workshop",
  fileId: "53c29362-8ac0-4ef1-b6e8-1a8f8b86e6d9",
  fileName: "Clip.3mf",
  revision: 2,
  revisionId: "d61bf381-4b1c-4b5e-8d25-98b9bde1c092",
};
const previous = "01604f03-9c02-4ced-9194-dfd26e819ce7";
const another = "0313ae99-6613-4ee0-858a-d11c096f6c43";
const answers = ["54817a90-1378-4045-ab2d-a2d66ed419fd", "246f015f-4ecb-4aee-9a7d-76bbf5650864"];
const save = "/api/slicer/results/save";
const history = `/api/projects/library/${source.projectId}/revisions/${source.revisionId}/server-slice-history`;
const digest = sha256(toolpath);
const target = (number: number): SliceSaveTarget => ({
  id: `job-${number}`,
  plate: `plate-${number}`,
  editorPlate: `plate${number}`,
  number,
  profile: offer,
  server: offer.server,
  version: offer.version,
  inputChecksum: digest,
  result: { checksum: digest, format: "gcode", messages: [], size: toolpath.length },
});
const candidate = (id: string, title: string) => ({
  revision_id: id,
  revision: 1,
  file_name: title,
  recipe: {
    engine_version: "older",
    settings: offer.settings,
    target: offer.target,
    estimates: { print_seconds: 61, filaments: [{ total_milligrams: 210 }] },
    output_sha256: sha256("older"),
  },
});

afterEach(resetFakeApi);

function open(...targets: SliceSaveTarget[]) {
  const runtime = new BrowserRuntime({
    installed: [
      { id: "slicer", apiBase: "/api/slicer/" },
      { id: "projects", apiBase: "/api/projects/" },
    ],
  });
  runtime.setSession({ epoch: 1, access: { role: "admin", profile: "maker", version: 1 } });
  const slice = new ServerSlice(runtime, { library: undefined, plates: [], preparePlate: async () => undefined });
  const host = document.createElement("div");
  const button = document.createElement("button");
  host.append(button);
  document.body.append(host);
  const dialog = new SaveSliceDialog(host);
  const [first] = targets;
  if (!first) throw new Error("Expected a selected plate");
  button.addEventListener("click", (event) => dialog.open(source, slice, first, event, targets));
  fireEvent.click(button);
  const element = screen.getByRole("dialog", { name: "Save sliced file" });
  return {
    dialog: within(element),
    close: () => {
      dialog.close();
      runtime.setSession(null);
      host.remove();
    },
  };
}

function reply(...targets: SliceSaveTarget[]) {
  return {
    project_id: source.projectId,
    source_revision_id: source.revisionId,
    revisions: targets.map(({ id, plate }, i) => ({ job: id, plate, revision_id: answers[i] })),
  };
}

test("compare a reviewed earlier result and save with that exact revision as the parent", async () => {
  const plate = target(1);
  const http = fakeApi({
    [`GET ${history}`]: { body: { previous: [candidate(previous, "Old.gcode"), candidate(another, "Other.gcode")] } },
    [`POST ${save}`]: { body: reply(plate) },
  });
  const { dialog, close } = open(plate);
  try {
    const branches = await dialog.findByRole("combobox", { name: "Previous slice for Plate 01" });
    expect(dialog.getByRole("button", { name: "Save revision" }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(branches, { target: { value: previous } });
    fireEvent.click(dialog.getByRole("button", { name: "Compare slices" }));
    expect(dialog.getByRole("heading", { name: "Compare slices" })).toBeInstanceOf(HTMLElement);
    expect(dialog.getByRole("status").getAttribute("data-slice-version")).toBe("not-offered");
    expect(http.sent("POST", save)).toHaveLength(0);
    fireEvent.click(dialog.getByRole("button", { name: "Back to review" }));
    fireEvent.click(dialog.getByRole("button", { name: "Save revision" }));
    await dialog.findByRole("link", { name: "Open in Library" });
    expect(http.sent("POST", save)[0]?.body).toMatchObject({
      items: [{ job: plate.id, plate: plate.plate, number: 1, parent_revision_id: previous }],
    });
  } finally {
    close();
  }
});

test("all selected results publish as one save and yield one exact link for each plate", async () => {
  const plates = [target(1), target(2)];
  const http = fakeApi({
    [`GET ${history}`]: { body: { previous: [] } },
    [`POST ${save}`]: { body: reply(...plates) },
  });
  const { dialog, close } = open(...plates);
  try {
    fireEvent.click(dialog.getByRole("button", { name: "Save all sliced plates" }));
    expect(http.sent("POST", save)).toHaveLength(0);
    await waitFor(() =>
      expect(dialog.getByRole("button", { name: "Save revisions" }).hasAttribute("disabled")).toBe(false),
    );
    fireEvent.click(dialog.getByRole("button", { name: "Save revisions" }));
    const first = await dialog.findByRole("link", { name: "Open Plate 01 in Library" });
    expect(first.getAttribute("href")).toBe(`/workspace/library/projects/${source.projectId}#revision-${answers[0]}`);
    expect(dialog.getByRole("link", { name: "Open Plate 02 in Library" }).getAttribute("href")).toBe(
      `/workspace/library/projects/${source.projectId}#revision-${answers[1]}`,
    );
    expect(http.sent("POST", save)).toHaveLength(1);
    expect(http.sent("POST", save)[0]?.body).toMatchObject({
      items: plates.map(({ id: job, plate, number }) => ({ job, plate, number })),
    });
  } finally {
    close();
  }
});

test("an unreadable slice history must be retried instead of silently creating a new branch", async () => {
  const plate = target(1);
  const http = fakeApi({ [`GET ${history}`]: { status: 503, body: {} } });
  const { dialog, close } = open(plate);
  try {
    await dialog.findByRole("alert");
    expect(dialog.getByRole("button", { name: "Save revision" }).hasAttribute("disabled")).toBe(true);
    http.route(`GET ${history}`, { body: { previous: [] } });
    fireEvent.click(dialog.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(dialog.getByRole("button", { name: "Save revision" }).hasAttribute("disabled")).toBe(false),
    );
    expect(http.sent("POST", save)).toHaveLength(0);
  } finally {
    close();
  }
});

test("an incomplete job identity cannot start a Library save", () => {
  const { inputChecksum: _digest, ...plate } = target(1);
  const http = fakeApi();
  const { dialog, close } = open(plate);
  try {
    expect(dialog.getByRole("alert")).toBeInstanceOf(HTMLElement);
    expect(dialog.getByRole("button", { name: "Save revision" }).hasAttribute("disabled")).toBe(true);
    expect(dialog.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(http.sent("POST", save)).toHaveLength(0);
  } finally {
    close();
  }
});
