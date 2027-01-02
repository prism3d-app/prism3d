import { expect, test } from "bun:test";
import { a1 } from "../../profiles/__tests__/generic";
import { genericSetup } from "../../profiles/generic";
import { EditorDocument } from "../editor-document";
import { PlatePlans } from "../plate-plans";

const selection = { distributionId: "fixture", key: "native", slots: 1 };

function setup(writable = () => true) {
  const document = new EditorDocument(
    () => true,
    () => {},
    writable,
  );
  const imported = [
    { number: 1, name: null },
    { number: 2, name: null },
  ];
  document.open(imported);
  const baseline = { ...document.snapshot(), physicalTarget: a1, printSetup: genericSetup(a1, "pla") };
  document.open(imported, baseline, baseline);
  const plans = new PlatePlans(undefined, document, async () => "unavailable");
  return { document, plans };
}

test("draft scopes preserve explicit zero and equal values, with one undo step per edit", () => {
  const { document, plans } = setup();
  expect(plans.draft("plate1")).toEqual({ global: {}, plate: {} });
  expect(plans.changeDraft("plate1", "global", "walls", 0)).toBe("changed");
  expect(document.hasChanges).toBe(true);
  expect(plans.changeDraft("plate1", "plate", "walls", 0)).toBe("changed");
  expect(plans.changeDraft("plate2", "global", "walls", 3)).toBe("changed");
  expect(plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 0 } });
  expect(plans.draft("plate2")).toEqual({ global: { walls: 3 }, plate: {} });
  expect(plans.process("plate1")).toBeUndefined();
  expect(plans.read("plate1")).toMatchObject({ selection: null, overrides: null });
  expect(document.command({ type: "undo" })).toBe(true);
  expect(plans.draft("plate1")).toEqual({ global: { walls: 0 }, plate: { walls: 0 } });
  expect(plans.changeDraft("plate2", "plate", "walls", null)).toBe("invalid");
  expect(plans.changeDraft("plate1", "global", "walls", 0)).toBe("invalid");
  expect(document.command({ type: "redo" })).toBe(true);
  expect(plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: { walls: 0 } });
});

test("removing the final sparse edit returns to the original setup without empty maps", () => {
  const { document, plans } = setup();
  plans.changeDraft("plate1", "global", "walls", 3);
  plans.changeDraft("plate1", "plate", "walls", 0);
  expect(plans.changeDraft("plate2", "global", "walls", null)).toBe("changed");
  expect(plans.hasDraft("plate2")).toBe(false);
  expect(plans.hasDraft("plate1")).toBe(true);
  expect(document.hasChanges).toBe(true);
  expect(plans.changeDraft("plate1", "plate", "walls", null)).toBe("changed");
  expect(document.hasChanges).toBe(false);
  const snapshot = document.snapshot();
  expect(snapshot).not.toHaveProperty("draftProcess");
  expect(snapshot.plates[0]).not.toHaveProperty("draftProcess");
});

test("draft edits invalidate pending unpinned work but never alter a sibling's native recipe", () => {
  const { document, plans } = setup();
  const second = plans.untilEdited("plate2");
  expect(plans.changeDraft("plate1", "plate", "walls", 2)).toBe("changed");
  expect(second?.aborted).toBe(false);
  plans.select("plate1", selection);
  const pinned = plans.untilEdited("plate1");
  const previous = plans.read("plate1");
  expect(plans.changeDraft("plate1", "plate", "walls", null)).toBe("invalid");
  expect(plans.changeDraft("plate1", "global", "walls", 3)).toBe("invalid");
  expect(plans.changeDraft("plate2", "global", "walls", 4)).toBe("changed");
  expect(second?.aborted).toBe(true);
  expect(plans.read("plate1")).toEqual(previous);
  expect(plans.process("plate1")).toEqual({ global: {}, plate: {} });
  expect(plans.draft("plate1")).toEqual({ global: { walls: 4 }, plate: { walls: 2 } });
  expect(plans.hasDraft("plate1")).toBe(false);
  expect(plans.hasDraft("plate2")).toBe(true);
  document.command({ type: "undo" });
  expect(pinned?.aborted).toBe(false);
  document.command({ type: "undo" });
  expect(plans.hasDraft("plate1")).toBe(true);
  expect(plans.draft("plate1")).toEqual({ global: {}, plate: { walls: 2 } });
  expect(document.revisions.geometry("plate1")).toBe(0);
});

test("draft dependencies are checked on direct edits, including inherited values on other plates", () => {
  const { document, plans } = setup();
  expect(plans.changeDraft("plate2", "plate", "style", "Grid")).toBe("dependency");
  expect(plans.changeDraft("plate1", "global", "support", true)).toBe("changed");
  expect(plans.changeDraft("plate2", "plate", "style", "Grid")).toBe("changed");
  const stamp = document.editStamp;
  expect(plans.changeDraft("plate1", "global", "support", false)).toBe("dependency");
  expect(document.editStamp).toBe(stamp);
  expect(plans.select("plate2", selection)).toBe(true);
  expect(plans.changeDraft("plate1", "global", "support", null)).toBe("changed");
  expect(plans.draft("plate2")?.plate).toEqual({ style: "Grid" });
});

test("invalid or read-only drafts cannot dirty the document, and callers cannot mutate retained values", () => {
  let writable = false;
  const { document, plans } = setup(() => writable);
  const stamp = document.editStamp;
  expect(plans.changeDraft("plate1", "global", "walls", 2)).toBe("invalid");
  writable = true;
  expect(plans.draft("plate9")).toBeUndefined();
  expect(plans.hasDraft("plate9")).toBe(false);
  expect(plans.changeDraft("plate9", "plate", "walls", 2)).toBe("invalid");
  expect(plans.changeDraft("plate1", "plate", "walls", 2.5)).toBe("invalid");
  expect(plans.changeDraft("plate1", "global", "unrecognized", 3)).toBe("invalid");
  expect(document.editStamp).toBe(stamp);
  expect(document.history.undo).toBe(false);
  plans.changeDraft("plate1", "global", "walls", 3);
  const draft = plans.draft("plate1");
  if (!draft) throw new Error("Missing draft");
  Reflect.set(draft.global, "walls", 5);
  expect(plans.draft("plate1")?.global).toEqual({ walls: 3 });
  document.capture().checkpoint();
  plans.changeDraft("plate1", "plate", "walls", 4);
  expect(document.stageDiscard()?.()).toBe(true);
  expect(plans.draft("plate1")).toEqual({ global: { walls: 3 }, plate: {} });
  expect(document.hasChanges).toBe(false);
});
