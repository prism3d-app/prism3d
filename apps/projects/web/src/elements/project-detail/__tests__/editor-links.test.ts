import { afterEach, expect, test } from "bun:test";
import { fireEvent, within } from "@testing-library/dom";
import { cleanupProjectsFixture } from "../../../screen/__tests__/fixture";
import { element } from "../project-detail";
import { fixture, history, part } from "./fixture";

afterEach(cleanupProjectsFixture);

const owners = (ids: string[]) => ids.map((id) => ({ id, apiBase: `/api/${id}/` }));
const design = {
  ...part,
  kind: "source" as const,
  file_name: "bracket.cad",
  revisions: part.revisions.map((revision) => ({ ...revision, file_name: "bracket.cad" })),
};
const files = { ...history, files: history.files.map((file) => (file.id === design.id ? design : file)) };

test("links an earlier revision by identity and restores the invoking link when its page returns", async () => {
  const { root, runtime, ui } = fixture({ files, installed: owners(["projects", "cad", "slicer"]) });
  const row = within(await ui.findByRole("group", { name: "bracket.cad, revision 2" }));
  const label = "Open in CAD: bracket.cad, revision 2";
  const link = row.getByRole("link", { name: label });
  expect(link.getAttribute("href")).toBe("/workspace/cad?project=bracket&file=part&revision=wide");
  expect(row.getByRole("link", { name: /^Open in Slicer/ }).getAttribute("href")).toBe(
    "/workspace/slicer?project=bracket&file=part&revision=wide",
  );

  // Stop native navigation so this test can remount the originating page like the shell does on Back.
  const stop = (event: Event) => event.preventDefault();
  document.addEventListener("click", stop, { once: true });
  fireEvent.click(link, { ctrlKey: true });
  expect(location.hash).toBe("");
  document.addEventListener("click", stop, { once: true });
  fireEvent.click(link);
  expect(location.hash).toBe("#revision-wide");
  root.remove();
  const next = new element();
  Object.assign(next, { runtime, projectId: "bracket" });
  document.body.append(next);
  const returned = await within(next).findByRole("link", { name: label });
  expect(document.activeElement).toBe(returned);
});

test("editor links require both a compatible saved file and an installed editor", async () => {
  const { ui } = fixture({
    files,
    installed: owners(["projects", "cad"]),
    ingressPath: "/api/hassio_ingress/projects",
  });
  const designRow = within(await ui.findByRole("group", { name: "bracket.cad, revision 1" }));
  expect(designRow.getByRole("link", { name: /^Open in CAD/ }).getAttribute("href")).toBe(
    "/api/hassio_ingress/projects/workspace/cad?project=bracket&file=part&revision=clip",
  );
  expect(designRow.queryByRole("link", { name: /^Open in Slicer/ })).toBeNull();
  const model = within(ui.getByRole("group", { name: "plate.3mf, revision 1" }));
  expect(model.queryByRole("link", { name: /^Open in/ })).toBeNull();
});

test("phones can still download a revision without being offered its editor", async () => {
  const dom: unknown = Reflect.get(window, "happyDOM");
  if (!dom || typeof dom !== "object" || !("setViewport" in dom) || typeof dom.setViewport !== "function") {
    throw new Error("Expected Happy DOM viewport controls");
  }
  const { innerWidth } = window;
  dom.setViewport({ width: 390 });
  try {
    const { ui } = fixture({ files, installed: owners(["projects", "cad", "slicer"]) });
    const row = within(await ui.findByRole("group", { name: "bracket.cad, revision 2" }));
    expect(row.queryByRole("link", { name: /^Open in/ })).toBeNull();
    expect(row.getByRole("link", { name: "Download bracket.cad, revision 2" }).getAttribute("href")).toBe(
      "/api/projects/library/bracket/revisions/wide/original",
    );
  } finally {
    dom.setViewport({ width: innerWidth });
  }
});
