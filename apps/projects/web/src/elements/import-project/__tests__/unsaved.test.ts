import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor } from "@testing-library/dom";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { choose, file, value } from "../../../intake/__tests__/fixtures";
import { cleanupProjectsFixture } from "../../../screen/__tests__/fixture";
import { open } from "./fixture";

afterEach(cleanupProjectsFixture);

test("adding files to Library asks once files are chosen, until they are removed again", async () => {
  open();
  await screen.findByLabelText("Choose files");
  expect(asksToLeave()).toBe(false);
  choose("Choose files", file("clip.step"));
  await screen.findByRole("form", { name: "Review import" });
  expect(asksToLeave()).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: /^Remove/ }));
  await screen.findByLabelText("Choose files");
  expect(asksToLeave()).toBe(false);
});

test("importing a 3MF asks once a file is chosen or its details are typed", async () => {
  open({}, "/workspace/library/import?source=listing");
  await screen.findByRole("form", { name: "Import 3MF" });
  expect(asksToLeave()).toBe(false);
  value("Project name", "Clamp");
  await waitFor(() => expect(asksToLeave()).toBe(true));
  value("Project name", "");
  await waitFor(() => expect(asksToLeave()).toBe(false));
  choose("3MF file", file("clip.3mf"));
  await waitFor(() => expect(asksToLeave()).toBe(true));
});
