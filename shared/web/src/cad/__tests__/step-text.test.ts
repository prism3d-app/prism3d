import { expect, test } from "bun:test";
import { stepText } from "../step-text";

const encode = (text: string) => new TextEncoder().encode(text);

test("leading comments and file padding are ignored without treating text inside them as an external reference", () => {
  const text = "ISO-10303-21;\n/* REFERENCE */\n'Do not load it''s REFERENCE';\nEND-ISO-10303-21;";
  expect(stepText(encode(`\n /* REFERENCE */ /* ordinary note */ ${text}\0\n`))).toBe(text);
  expect(stepText(encode(`/* never closed ${text}`))).toEqual({ status: "damaged" });
});

test("legacy Windows-1252 STEP names are decoded without replacing accented bytes", () => {
  const text = "ISO-10303-21;\n'Gehäuse';\nEND-ISO-10303-21;";
  const legacy = Uint8Array.from(text, (character) => character.charCodeAt(0));
  expect(stepText(legacy)).toBe(text);
});

test("a real external reference or embedded zero byte is not normalized into a safe file", () => {
  const source = (data: string) => encode(`ISO-10303-21;\n${data}\nEND-ISO-10303-21;`);
  expect(stepText(source("rEfErEnCe;"))).toEqual({ status: "unsafe" });
  expect(stepText(source("HEADER;\0ENDSEC;"))).toEqual({ status: "unsafe" });
});
