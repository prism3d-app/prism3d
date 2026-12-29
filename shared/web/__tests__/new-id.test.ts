import { expect, test } from "bun:test";
import { newId } from "../src/new-id";

test("the HTTP-compatible ID helper encodes a UUID v4", () => {
  const id = newId();
  expect(id.split("-").map((part) => part.length)).toEqual([8, 4, 4, 4, 12]);
  expect(id[14]).toBe("4");
  expect(["8", "9", "a", "b"]).toContain(id.charAt(19));
});
