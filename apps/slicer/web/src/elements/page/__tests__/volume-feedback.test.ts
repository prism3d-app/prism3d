import { expect, test } from "bun:test";
import { bodyId } from "@prism3d/shared/viewport";
import { within } from "@testing-library/dom";
import { render } from "lit";
import { partKey } from "../../../open/part-placements";
import { referenceVolume } from "../../../physical-target/reference-volume";
import { markOutside, volumeNotice, volumeStatus } from "../volume-feedback";

test("every leaf is marked for the affected occurrence and normal selection returns when it fits", () => {
  const part = { source: 0, plate: 1, index: 0 };
  const bodies = [0, 1, 2].map((i) => ({
    id: bodyId(String(i)),
    geometry: { points: new Float32Array() },
    highlighted: i === 1,
  }));
  const occurrences = [
    {
      part,
      start: 0,
      end: 2,
      bounds: [
        [0, 0, 0],
        [1, 1, 1],
      ],
      name: "Assembly",
    },
    {
      part: { ...part, index: 1 },
      start: 2,
      end: 3,
      bounds: [
        [0, 0, 0],
        [1, 1, 1],
      ],
      name: "Other",
    },
  ] as const;
  const outside = markOutside(bodies, occurrences, new Set([partKey(part)]));
  expect(outside[0]).toMatchObject({ color: expect.any(Array), highlighted: false });
  expect(outside[1]).toMatchObject({ color: expect.any(Array), highlighted: false });
  expect(outside[1]?.color).not.toEqual(outside[0]?.color);
  expect(outside[2]).toBe(bodies[2]);
  expect(markOutside(bodies, occurrences, undefined)).toBe(bodies);
});

test("unknown geometry is not fit and long lists remain available in the part panel", () => {
  const root = document.createElement("div");
  render(volumeStatus(null, undefined), root);
  expect(within(root).getByText("Printer fit is unknown.")).toBeDefined();
  render(volumeStatus({ ...referenceVolume, kind: "target" }, { outside: [], unverified: false }), root);
  expect(within(root).getByText(/Parts fit the build volume\. Snapmaker U1/)).toBeDefined();
  expect(within(root).queryByText("Reference only")).toBeNull();
  const part = { source: 0, plate: 1, index: 0 };
  render(
    volumeNotice({
      outside: [0, 1, 2, 3].map((index) => ({ part: { ...part, index }, name: null })),
      unverified: false,
    }),
    root,
  );
  expect(within(root).getByText(/Part 1, Part 2, Part 3 and 1 more/)).toBeDefined();
});
