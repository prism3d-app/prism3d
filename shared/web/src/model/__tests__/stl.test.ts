import { expect, test } from "bun:test";
import { readStl } from "../stl";

const encode = (value: string) => new TextEncoder().encode(value);
const points = [0, 0, 1, 1.5, -40, 0, 0, 1, 0];
const facet = `facet normal 0 0 1
  outer loop
   vertex 0 0 1
   vertex +1.5 -4E1 0
   vertex 0 1 0
  endloop
endfacet`;
const ascii = `solid roof
${facet}
endsolid roof`;

function binary() {
  const bytes = new Uint8Array(134);
  bytes.set(encode("solid roof"));
  const view = new DataView(bytes.buffer);
  view.setUint32(80, 1, true);
  for (const [i, value] of points.entries()) view.setFloat32(96 + 4 * i, value, true);
  return bytes;
}

test("binary solid headers and ASCII files produce the same wound vertices, even inside a larger buffer", () => {
  const buffer = new Uint8Array(155);
  buffer.set(binary(), 11);
  for (const bytes of [buffer.subarray(11, 145), encode(ascii.replaceAll("\n", "\r\n"))]) {
    expect(readStl(bytes, 1)).toEqual({ status: "ready", points: new Float32Array(points), hasAttributes: false });
  }
});

test("a nonstandard attribute word is reported without changing the mesh", () => {
  const bytes = binary();
  bytes[133] = 128;
  expect(readStl(bytes, 1)).toEqual({ status: "ready", points: new Float32Array(points), hasAttributes: true });
});

test("one bad record rejects the whole input, not just the bad facet", () => {
  const zero = binary();
  zero.fill(0, 96);
  const infinite = binary();
  new DataView(infinite.buffer).setFloat32(88, Number.POSITIVE_INFINITY, true);
  for (const bytes of [zero, infinite, binary().slice(0, -1), new Uint8Array(84), new Uint8Array([255])]) {
    expect(readStl(bytes, 2)).toEqual({ status: "damaged" });
  }
  for (const altered of [
    ascii.replace("1.5", "1.5mm"),
    ascii.replace("0 1 0", "0 0 1"),
    ascii.replace("outer loop", "outer"),
    ascii.replace("roof", "\0"),
    ascii.replace("endfacet", ""),
    ascii.replace("endsolid roof", ""),
    `${ascii}\nmore`,
    `solid\n${facet}\nfacet normal 0 0 1\nendsolid`,
    "solid\nendsolid",
  ]) {
    expect(readStl(encode(altered), 2)).toEqual({ status: "damaged" });
  }
});

test("the caller can cap triangles independently of the input length", () => {
  const two = encode(`solid\n${facet}\n${facet}\nendsolid`);
  expect(readStl(two, 1)).toEqual({ status: "too-large" });
  expect(readStl(two, 2)).toMatchObject({ points: new Float32Array([...points, ...points]) });
  expect(readStl(binary(), 0)).toEqual({ status: "too-large" });
  expect(readStl(encode(ascii.replace("roof", "a".repeat(4096))), 1)).toEqual({ status: "too-large" });
});
