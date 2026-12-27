import { afterEach, expect, test } from "bun:test";
import { screen, waitFor } from "@testing-library/dom";
import { asksToLeave } from "../../../../../../../shared/web/__tests__/unsaved";
import { click, previewFile, toCheck } from "./actions";
import { mountImport, resetImport } from "./fixture";

afterEach(resetImport);

test("a chosen spool list asks until it is imported, and Cancel gives it up", async () => {
  await mountImport();
  expect(asksToLeave()).toBe(false);
  await previewFile();
  expect(asksToLeave()).toBe(true);
  expect(screen.getByRole("link", { name: "Cancel" }).dataset["discard"]).toBe("");
  expect(screen.getByRole("link", { name: "← My spools" }).dataset["discard"]).toBeUndefined();
});

test("an imported spool list no longer asks", async () => {
  await mountImport();
  await toCheck();
  click(/^Import \d+ spools/);
  await waitFor(() => expect(asksToLeave()).toBe(false));
});
