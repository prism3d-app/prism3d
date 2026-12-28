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
    expect(readStl(bytes, 1)).toEqual({
      status: "ready",
      points: new Float32Array(points),
      hasAttributes: false,
      skipped: 0,
    });
  }
});

test("a nonstandard attribute word is reported without changing the mesh", () => {
  const bytes = binary();
  bytes[133] = 128;
  expect(readStl(bytes, 1)).toEqual({
    status: "ready",
    points: new Float32Array(points),
    hasAttributes: true,
    skipped: 0,
  });
});

test("binary records stop at the declared count and ignore stored normals", () => {
  const bytes = new Uint8Array(184);
  bytes.set(binary());
  bytes.fill(255, 134);
  expect(readStl(bytes, 1)).toMatchObject({ status: "ready", points: new Float32Array(points) });
  const view = new DataView(bytes.buffer);
  view.setFloat32(84, Number.NaN, true);
  view.setFloat32(88, 1e20, true);
  expect(readStl(bytes.subarray(0, 134), 1)).toMatchObject({ status: "ready", points: new Float32Array(points) });
});

test("an ASCII normal needs three fields, but the vertex order sets the winding", () => {
  const withNormal = (value: string) => encode(ascii.replace("normal 0 0 1", `normal ${value}`));
  expect(readStl(withNormal("nan 1e50 -inf"), 1)).toMatchObject({ status: "ready", points: new Float32Array(points) });
  expect(readStl(withNormal("0 1"), 1)).toEqual({ status: "damaged" });
});

test("ASCII solids contribute their facets to one part, in file order", () => {
  const two = `${ascii}\n${ascii.replaceAll("roof", "wall").replace("-4E1", "77")}`;
  expect(readStl(encode(two), 2)).toMatchObject({
    status: "ready",
    points: new Float32Array([...points, 0, 0, 1, 1.5, 77, 0, 0, 1, 0]),
  });
  expect(readStl(encode(two), 1)).toEqual({ status: "too-large" });
  expect(readStl(encode(`${ascii}\nsolid wall`), 2)).toEqual({ status: "damaged" });
});

test("collapsed facets use up the input budget but do not add vertices to either result", () => {
  const bytes = new Uint8Array(184);
  new DataView(bytes.buffer).setUint32(80, 2, true);
  bytes.set(binary().subarray(84), 134);
  const collapsed = facet.replace("0 1 0", "0 0 1");
  for (const content of [bytes, encode(`solid\n${collapsed}\n${facet}\nendsolid`)]) {
    expect(readStl(content, 2)).toMatchObject({ status: "ready", points: new Float32Array(points), skipped: 1 });
    expect(readStl(content, 1)).toEqual({ status: "too-large" });
  }
});

test("one bad record rejects the whole input, not just the bad facet", () => {
  const zero = binary();
  zero.fill(0, 96);
  const infinite = binary();
  new DataView(infinite.buffer).setFloat32(96, Number.POSITIVE_INFINITY, true);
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
