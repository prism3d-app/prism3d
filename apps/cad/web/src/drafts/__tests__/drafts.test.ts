import { beforeEach, expect, test } from "bun:test";
import { waitFor } from "@testing-library/dom";
import { discardDraft, type Keep, keepDraft, listDrafts, readDraft, watchDrafts } from "../drafts";
import { freshStorage } from "./fresh";

beforeEach(freshStorage);

const guide: Keep = { id: "a", profile: "maker", name: "Cable guide", editedAt: 1, writer: "tab 1", stamp: "s1" };
const file = (text: string) => new Blob([text]);
const textOf = async (id: string) => (await readDraft(id, "maker"))?.file.text();
const names = async (profile = "maker") => (await listDrafts(profile)).map(({ name }) => name);

test("the last edited design is listed first, and each profile has only its own", async () => {
  await keepDraft(guide, file("guide"), "x");
  await keepDraft({ ...guide, id: "b", name: "Desk clamp", editedAt: 2 }, file("clamp"), "x");
  await keepDraft({ ...guide, id: "c", name: "Secret", profile: "someone-else" }, file("secret"), "x");
  expect(await names()).toEqual(["Desk clamp", "Cable guide"]);
  expect(await names("someone-else")).toEqual(["Secret"]);
  expect(await readDraft("c", "maker")).toBeUndefined();
});

test("the same open design replaces what it kept before", async () => {
  expect(await keepDraft(guide, file("one"), "x")).toBe("a");
  expect(await keepDraft({ ...guide, stamp: "s2" }, file("two"), "x")).toBe("a");
  expect(await textOf("a")).toBe("two");
  expect(await names()).toHaveLength(1);
});

test("a design opened again goes on in the same place", async () => {
  await keepDraft(guide, file("one"), "x");
  const seen = (await readDraft("a", "maker"))?.draft.stamp;
  expect(await keepDraft({ ...guide, writer: "tab 2", stamp: "s2", seen }, file("two"), "x")).toBe("a");
  expect(await textOf("a")).toBe("two");
});

test("two tabs that change the same design keep one each", async () => {
  await keepDraft(guide, file("start"), "x");
  await keepDraft({ ...guide, writer: "tab 2", stamp: "s2", seen: "s1" }, file("second"), "x");
  // The first tab wrote before the second one, so it no longer owns what is there.
  const third = { ...guide, writer: "tab 3", stamp: "s3", seen: "s1" };
  expect(await keepDraft(third, file("third"), "other")).toBe("other");
  expect([await textOf("a"), await textOf("other")]).toEqual(["second", "third"]);
});

test("a discarded design is gone, and a tab that still has it open can keep it again", async () => {
  await keepDraft(guide, file("one"), "x");
  await discardDraft("a");
  expect([await names(), await textOf("a")]).toEqual([[], undefined]);
  expect(await keepDraft({ ...guide, stamp: "s2" }, file("two"), "x")).toBe("a");
  expect(await names()).toEqual(["Cable guide"]);
});

test("others hear of each change until they stop listening", async () => {
  let heard = 0;
  const stop = watchDrafts(() => {
    heard += 1;
  });
  await keepDraft(guide, file("one"), "x");
  await waitFor(() => expect(heard).toBe(1));
  await discardDraft("a");
  await waitFor(() => expect(heard).toBe(2));
  stop();
  await keepDraft(guide, file("one"), "x");
  expect(heard).toBe(2);
});

test("a write that fails leaves what was there and says so", async () => {
  await keepDraft(guide, file("one"), "x");
  const { put } = IDBObjectStore.prototype;
  IDBObjectStore.prototype.put = function (...given: Parameters<typeof put>) {
    if (this.name === "files") throw new DOMException("Full", "QuotaExceededError");
    return put.apply(this, given);
  };
  try {
    await expect(keepDraft({ ...guide, name: "Changed" }, file("two"), "x")).rejects.toThrow("Full");
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  expect([await names(), await textOf("a")]).toEqual([["Cable guide"], "one"]);
});

test("a browser that refuses its storage says so", async () => {
  await listDrafts("maker");
  const newer = indexedDB.open("prism3d-cad", 2);
  await new Promise((resolve) => newer.addEventListener("success", resolve));
  newer.result.close();
  await expect(listDrafts("maker")).rejects.toThrow();
});
