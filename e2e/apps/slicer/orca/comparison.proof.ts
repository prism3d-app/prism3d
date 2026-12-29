import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect } from "@playwright/test";
import { deposition, motion } from "./deposition";
import { checkSlice, file, project, stl, test, translated } from "./fixture";
import { resolved, stock } from "./stock";

const reference = resolve(import.meta.dirname, "../../../../target/orca-native");
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// Regression evidence for a NO-GO, not a list of acceptable differences.
// Cover the entire executable stream, including opaque startup macros. Any
// new delta, even if the first mismatched command stays the same, fails.
const observed = {
  original: {
    native: "abdb2460c39bc70756d7b7bb2b90e1bd1d005e5e9feab006ade11897281b9e21",
    browser: "360d0d0965d647fa56a5c03f8f87ee442ecb7838ac235c1a32e7bb1785f27f98",
  },
  moved: {
    native: "3724b9898e556a59156598ebbe9af8f5d0ac837757f3e169786450f7ecdc0950",
    browser: "01af47df35b238fc9da8a9c65793ae717a3206470fd6c8be7091047e46243af3",
  },
};

function inspect(bytes: Buffer, left: number) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const { commands, estimates, config } = stock(text, left);
  const layers = motion(text);
  const moves = layers.flat();
  const summary = {
    ...deposition(bytes, left),
    estimates,
    moves: moves.length,
    extrusion: moves.reduce((sum, move) => sum + move.extrusion, 0),
    feeds: [...new Set(moves.map((move) => move.feed))].sort((a, b) => a - b),
    commands: digest(commands.join("\n")),
    effective: digest(config.join("\n")),
  };
  return { summary, commands, layers, config };
}

type Inspection = ReturnType<typeof inspect>;

function difference(native: Inspection, browser: Inspection) {
  const first = native.commands.findIndex((command, index) => browser.commands[index] !== command);
  const index = first < 0 ? native.commands.length : first;
  const layers = native.layers.map((moves, i) => {
    const actual = browser.layers[i] ?? [];
    const feeds = moves.map((move, j) => Math.abs(move.feed - (actual[j]?.feed ?? 0)));
    const xyz = moves.filter((move, j) => move.xyz.some((axis, k) => axis !== actual[j]?.xyz[k])).length;
    const e = moves.filter((move, j) => move.extrusion !== actual[j]?.extrusion).length;
    return { layer: i + 1, xyz, e, maxFeedDelta: Math.max(...feeds), countDelta: actual.length - moves.length };
  });
  return {
    first: { index, native: native.commands[index], browser: browser.commands[index] },
    layers: layers.filter(({ xyz, e, maxFeedDelta, countDelta }) => xyz || e || maxFeedDelta || countDelta),
  };
}

function compare(native: Inspection, browser: Inspection) {
  expect(browser.config).toEqual(native.config);
  expect(browser.summary.estimates).toEqual(native.summary.estimates);
  expect(browser.summary.roles).toEqual(native.summary.roles);
  const { first, layers } = difference(native, browser);
  if (first.native !== first.browser || layers.length) return { status: "blocked", first, layers } as const;
  return { status: "match" } as const;
}

test("reject altered settings, missing layers and unexpected machine commands", async () => {
  const native = await readFile(resolve(reference, "original.gcode"));
  const expected = inspect(native, 33);
  const changed = (before: string, after: string) => {
    const text = native.toString("utf8").replace(before, after);
    return () => compare(expected, inspect(Buffer.from(text), 33));
  };
  expect(compare(expected, inspect(native, 33))).toEqual({ status: "match" });
  expect(changed("; curr_bed_type = Textured PEI Plate", "; curr_bed_type = Cool Plate")).toThrow("Wrong U1 bed");
  expect(changed(";LAYER_CHANGE\n", "")).toThrow("Expected 15 U1 layers");
  for (const [before, after, browser] of [
    ["\nPRINT_START\n", "\nPRINT_START\nM112\n", "M112"],
    ["M104 T0 S220", "M104 T0 S400", "M104 T0 S400"],
    ["G1 F2400", "G1 F9600", "G1 F9600"],
  ] as const) {
    expect(changed(before, after)()).toMatchObject({ status: "blocked", first: { browser } });
  }
});

for (const [name, input, left] of [
  ["original", stl, 33],
  ["moved", translated(project.buffer), 63],
] as const) {
  test(`block ${name} U1 qualification on path mismatch`, async ({ page, browserName }, info) => {
    const executable = await readFile(resolve(reference, "native.sha256"), "utf8");
    expect(executable.trim()).toBe(
      "c385753ce3100837399cc0fa8b3b52f2b84dd26f5126093dcd0eefd74594848f  native-build/reference",
    );
    const native = await readFile(resolve(reference, `${name}.gcode`));
    const settings = await readFile(resolve(reference, `${name}.json`));
    expect(digest(settings)).toBe("b92e016e83cf40512c19340e0eb6d49621ef4c2334b243f9dda462658f6e4f06");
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
    const actual = inspect(browser, left);
    const verdict = compare(expected, actual);
    const evidence = {
      name,
      executable: executable.trim(),
      browserName,
      version: page.context().browser()?.version(),
      input: digest(input.buffer),
      nativeMesh: digest(mesh),
      native: digest(native),
      settings: digest(settings),
      browser: digest(browser),
      nativePlan: expected.summary,
      browserPlan: actual.summary,
      verdict,
    };
    console.log(JSON.stringify({ name, verdict }));
    await info.attach(`${name} U1 comparison`, { body: JSON.stringify(evidence), contentType: "application/json" });
    await writeFile(info.outputPath(`${name}.json`), JSON.stringify(evidence, null, 2));
    expect(verdict).toMatchObject({
      status: "blocked",
      first: { index: 107, native: "G1 F2719", browser: "G1 F2720" },
    });
    expect({ native: expected.summary.commands, browser: actual.summary.commands }).toEqual(observed[name]);
    expect(expected.summary.effective).toBe("5bf488a4e58b6a34517fe9d023510bb5cdc25f3749d418ebff8bf079513bef8d");
  });
}
