import { expect, test } from "bun:test";
import { isPrintUploads, PRINT_UPLOADS, printUploadAddress, printUploadId } from "../src/print-uploads";

const id = "d4464fe5-f670-41c5-a3a0-becd71e938ff";

test("links use the canonical address and reopen the same upload when a bookmark encodes part of its ID", () => {
  expect(printUploadAddress(id)).toBe(`${PRINT_UPLOADS}/${id}`);
  expect(isPrintUploads(PRINT_UPLOADS)).toBe(true);
  const encoded = `${PRINT_UPLOADS}/${id.slice(0, -1).toUpperCase()}%66`;
  expect(isPrintUploads(encoded)).toBe(true);
  expect(printUploadId(encoded)).toBe(id);
});

test.each(["", "/", "/not%2Fa%2Fdetail", "/%zz", "/upload/nested"])("doesn't read an ID from suffix %s", (suffix) => {
  expect(printUploadId(PRINT_UPLOADS + suffix)).toBeUndefined();
});
