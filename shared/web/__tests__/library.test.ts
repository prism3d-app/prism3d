import { expect, test } from "bun:test";
import { revisionEditorPath, revisionSelection, sameRevision, supportsRevision } from "../src/library";

const exact = { projectId: "project-id", fileId: "file_id", revisionId: "r1" };

test("editor addresses carry only the exact Library identities", () => {
  const address = new URL(revisionEditorPath("cad", exact), location.origin);
  expect(address.pathname).toBe("/workspace/cad");
  expect([...address.searchParams.keys()]).toEqual(["project", "file", "revision"]);
  expect(revisionSelection(address.search)).toEqual(exact);
  expect(revisionSelection("?view=files")).toBeUndefined();
});

test.each([
  "?project=p",
  "?project=p&file=f&revision=",
  "?project=p&file=f&revision=r&revision=latest",
  "?project=p&file=%2f&revision=r",
  "?project=p&file=f&revision=..",
])("rejects an ambiguous or unsafe revision address: %s", (query) => {
  expect(revisionSelection(query)).toBeNull();
});

test("a revision can only match its own project and logical file", () => {
  expect(sameRevision(exact, exact)).toBe(true);
  expect(sameRevision(exact, undefined)).toBe(false);
  expect(sameRevision(exact, { ...exact, projectId: "other" })).toBe(false);
  expect(sameRevision(exact, { ...exact, fileId: "other" })).toBe(false);
  expect(sameRevision(exact, { ...exact, revisionId: "newer" })).toBe(false);
});

test("editor choices use supported saved extensions, not device-only or unrecognized names", () => {
  expect(supportsRevision("cad", "Part.CAD")).toBe(true);
  expect(supportsRevision("cad", "Part.step")).toBe(false);
  expect(supportsRevision("slicer", "Part.step")).toBe(true);
  expect(supportsRevision("slicer", "Output.gcode")).toBe(true);
  expect(supportsRevision("slicer", "Output.bgcode")).toBe(false);
  expect(supportsRevision("slicer", "stl")).toBe(false);
});
