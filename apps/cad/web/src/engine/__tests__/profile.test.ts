import { expect, test } from "bun:test";
import type { Flat } from "../engine";
import { type LineCurve, profileIssue } from "../profile";

function loop(first: Flat, ...rest: Flat[]) {
  const curves: LineCurve[] = [];
  let from = first;
  for (const to of [...rest, first]) {
    curves.push({ kind: "line", item: `line_${curves.length + 1}`, from, to });
    from = to;
  }
  return { curves };
}

test("extrusion eligibility distinguishes concavity, crossing, endpoint contacts and collapsed area", () => {
  const concave = loop([0, 0], [8, 0], [8, 8], [4, 2], [0, 8]);
  expect(profileIssue(concave)).toBeUndefined();
  expect(profileIssue({ ...concave, open: true })).toBe("open");
  expect(profileIssue(loop([0, 0], [8, 0], [3, 6], [3, -4], [8, -4]))).toBe("crossing");
  expect(profileIssue(loop([0, 0], [8, 0], [8, 8], [4, 0], [0, 8]))).toBe("crossing");
  expect(profileIssue(loop([0, 0], [8, 0], [3, 0]))).toBe("degenerate");
  expect(profileIssue(loop([0, 0], [8, 0], [8, 0], [0, 8]))).toBe("degenerate");
  expect(profileIssue(loop([0, 0], [8, 0], [4, 0.000001]))).toBe("degenerate");
  expect(profileIssue(loop([0, 0], [4, 0], [8, 0], [8, 5], [0, 5]))).toBeUndefined();
});
