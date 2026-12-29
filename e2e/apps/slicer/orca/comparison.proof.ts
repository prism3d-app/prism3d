import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect } from "@playwright/test";
import { deposition, motion } from "./deposition";
import { checkSlice, file, project, stl, test, translated } from "./fixture";
import { resolved, stock } from "./stock";

const reference = resolve(import.meta.dirname, "../../../../target/orca-native");
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function inspect(bytes: Buffer, left: number) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const { commands, estimates, config } = stock(text, left);
  const moves = motion(text);
  const summary = {
    ...deposition(bytes, left),
    estimates,
    moves: moves.length,
    extrusion: moves.reduce((sum, move) => sum + move.extrusion, 0),
    feeds: [...new Set(moves.map((move) => move.feed))].sort((a, b) => a - b),
    commands: digest(commands.join("\n")),
    effective: digest(config.join("\n")),
  };
  return { summary, commands, moves, config };
}

function compare(expected: ReturnType<typeof inspect>, bytes: Buffer, left: number) {
  const actual = inspect(bytes, left);
  for (let i = 0; i < Math.max(expected.commands.length, actual.commands.length); i++) {
    if (expected.commands[i] !== actual.commands[i]) {
      throw new Error(`U1 command ${i}: expected ${expected.commands[i]}, received ${actual.commands[i]}`);
    }
  }
  expect(actual.config).toEqual(expected.config);
  expect(actual.moves).toEqual(expected.moves);
  expect(actual.summary).toEqual(expected.summary);
}

test("reject altered settings, missing layers and unexpected machine commands", async () => {
  const native = await readFile(resolve(reference, "original.gcode"));
  const expected = inspect(native, 33);
  const changed = (before: string, after: string) => {
    const text = native.toString("utf8").replace(before, after);
    return () => compare(expected, Buffer.from(text), 33);
  };
  expect(changed("; curr_bed_type = Textured PEI Plate", "; curr_bed_type = Cool Plate")).toThrow(/Cool Plate/);
  expect(changed(";LAYER_CHANGE\n", "")).toThrow(/15/);
  expect(changed("\nPRINT_START\n", "\nPRINT_START\nM112\n")).toThrow(/received M112/);
  expect(changed("M104 T0 S220", "M104 T0 S400")).toThrow(/S400/);
  expect(changed("G1 F2400", "G1 F9600")).toThrow(/F9600/);
});

for (const [name, input, left] of [
  ["original", stl, 33],
  ["moved", translated(project.buffer), 63],
] as const) {
  test(`compare ${name} U1 deposition with the same-source native build`, async ({ page, browserName }, info) => {
    const native = await readFile(resolve(reference, `${name}.gcode`));
    const settings = await readFile(resolve(reference, `${name}.json`));
    const mesh = await readFile(resolve(reference, `${name}.stl`));
    if (name === "original") expect(mesh).toEqual(stl.buffer);
    resolved(JSON.parse(settings.toString("utf8")));
    const expected = inspect(native, left);
    await file(page).setInputFiles(input);
    const { bytes: browser, positions } = await checkSlice(page, left);
    // Independently compare the 12 actual triangles, not just a preview
    // which could hide a wrong transform.
    const triangles = mesh.readUInt32LE(80);
    expect(triangles).toBe(12);
    const expectedPoints = Array.from({ length: triangles * 9 }, (_, i) =>
      mesh.readFloatLE(96 + Math.floor(i / 9) * 50 + (i % 9) * 4),
    );
    expect(positions).toEqual(expectedPoints);
    await writeFile(info.outputPath(`${name}.gcode`), browser);
    const evidence = {
      name,
      browserName,
      version: page.context().browser()?.version(),
      input: digest(input.buffer),
      nativeMesh: digest(mesh),
      native: digest(native),
      settings: digest(settings),
      browser: digest(browser),
      ...expected.summary,
    };
    console.log(JSON.stringify(evidence));
    await info.attach(`${name} U1 comparison`, { body: JSON.stringify(evidence), contentType: "application/json" });
    compare(expected, browser, left);
  });
}
