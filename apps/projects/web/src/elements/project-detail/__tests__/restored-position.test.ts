import { afterEach, expect, spyOn, test } from "bun:test";
import { cleanupProjectsFixture } from "../../../screen/__tests__/fixture";
import { fixture, hash, snapshot, summary, warehouse } from "./fixture";

const focus = spyOn(HTMLElement.prototype, "focus");
const address = "/workspace/library/projects/bracket";
const routes = {
  [`GET ${warehouse}`]: { body: { snapshots: [summary] } },
  [`GET ${warehouse}/baseline`]: { body: snapshot },
};

afterEach(() => {
  window.scrollTo(0, 0);
  focus.mockClear();
  cleanupProjectsFixture();
});

/** Whether focusing the element was allowed to scroll the page to it. */
function scrolledTo(target: HTMLElement) {
  expect(document.activeElement === target).toBe(true);
  const call = focus.mock.contexts.lastIndexOf(target);
  return !focus.mock.calls[call]?.[0]?.preventScroll;
}

test("a linked revision takes focus without moving a restored page, and a later link scrolls", async () => {
  window.scrollTo(0, 120);
  const { ui } = fixture({ path: `${address}#revision-thin` });
  expect(scrolledTo(await ui.findByRole("group", { name: "thin.obj, revision 3" }))).toBe(false);
  hash("#revision-import");
  const imported = await ui.findByRole("group", { name: "plate.3mf, revision 1" });
  await Promise.resolve();
  expect(scrolledTo(imported)).toBe(true);
});

test("a linked snapshot takes focus without moving a restored page", async () => {
  window.scrollTo(0, 120);
  const { ui } = fixture({ path: `${address}#snapshot-baseline`, routes });
  expect(scrolledTo(await ui.findByRole("heading", { name: "Baseline" }))).toBe(false);
});

test("a revision link scrolls when the page opens at the top or is followed inside Projects", async () => {
  const top = fixture({ path: `${address}#revision-thin` });
  expect(scrolledTo(await top.ui.findByRole("group", { name: "thin.obj, revision 3" }))).toBe(true);
  cleanupProjectsFixture();

  window.scrollTo(0, 120);
  const followed = fixture({ path: `${address}#revision-thin` });
  Object.assign(followed.root, { arrived: true });
  expect(scrolledTo(await followed.ui.findByRole("group", { name: "thin.obj, revision 3" }))).toBe(true);
});
