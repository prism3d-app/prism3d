import { expect, test } from "bun:test";
import { arcCurve } from "../arc";
import type { Flat } from "../engine";
import { type LineCurve, profileIssue } from "../profile";

function arc(centre: Flat, radius: number, start: number, sweep: number) {
  const curve = arcCurve("arc", centre, radius, start, sweep);
  if (!curve) throw new Error("Expected a usable arc");
  return curve;
}

function chain(first: Flat, ...rest: Flat[]) {
  const curves: LineCurve[] = [];
  let from = first;
  for (const to of rest) {
    curves.push({ kind: "line", item: `line_${curves.length + 1}`, from, to });
    from = to;
  }
  return curves;
}

function loop(first: Flat, ...rest: Flat[]) {
  return { curves: chain(first, ...rest, first) };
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

test("an arc and chord form a closed outline in either order, but an arc does not close itself", () => {
  const bend = arc([0, 0], 5, 0, 180);
  const chord = chain(bend.to, bend.from);
  expect(profileIssue({ curves: [bend, ...chord] })).toBeUndefined();
  expect(profileIssue({ curves: [...chord, bend] })).toBeUndefined();
  expect(profileIssue({ curves: [bend, ...chord], open: true })).toBe("open");
  expect(profileIssue({ curves: [bend, ...chain(bend.to, [5, -0.01])] })).toBe("open");
});

test("the area of a shallow arc and chord can be too small even though their lengths are usable", () => {
  const bend = arc([0, 0], 5, 0, 0.05);
  expect(profileIssue({ curves: [bend, ...chain(bend.to, bend.from)] })).toBe("degenerate");
});

test("an arc with endpoints off its supporting circle is not handed to the kernel", () => {
  const bend = arc([0, 0], 5, 0, 180);
  expect(profileIssue({ curves: [{ ...bend, radius: 6 }, ...chain(bend.to, bend.from)] })).toBe("degenerate");
});

test("a crossing or even tangency between nonadjacent lines and arcs is refused", () => {
  const bend = arc([0, 0], 5, 0, 180);
  expect(profileIssue({ curves: [bend, ...chain(bend.to, [-6, 4], [6, 4], bend.from)] })).toBe("crossing");
  expect(profileIssue({ curves: [bend, ...chain(bend.to, [-6, 5], [6, 5], bend.from)] })).toBe("crossing");
  expect(profileIssue({ curves: [bend, ...chain(bend.to, [-6, 6], [6, 6], bend.from)] })).toBeUndefined();
});

test("an adjacent line and arc must not intersect a second time past their join", () => {
  const bend = arc([0, 0], 5, 0, 180);
  expect(profileIssue({ curves: [bend, ...chain(bend.to, [4, 4], bend.from)] })).toBe("crossing");
});

test("a crossing or even tangency between nonadjacent arcs is refused", () => {
  const bend = arc([0, 0], 5, 0, 180);
  const outline = (height: number) => {
    const other = arc([0, height], 2, 180, 180);
    return {
      curves: [bend, ...chain(bend.to, [-6, height], other.from), other, ...chain(other.to, [6, height], bend.from)],
    };
  };
  expect(profileIssue(outline(6))).toBe("crossing");
  expect(profileIssue(outline(7))).toBe("crossing");
  expect(profileIssue(outline(8))).toBeUndefined();
});

test("adjacent arcs on different circles must not intersect a second time past their join", () => {
  const bend = arc([0, 0], 5, 0, 180);
  const outline = (sweep: number) => {
    const other = arc([-5, 3], 3, -90, sweep);
    return { curves: [bend, other, ...chain(other.to, [6, 6], bend.from)] };
  };
  expect(profileIssue(outline(180))).toBe("crossing");
  expect(profileIssue(outline(-180))).toBeUndefined();
});

test("a complementary pair of arcs closes, but a pair that retraces the same circle does not", () => {
  const bend = arc([0, 0], 5, 0, 180);
  expect(profileIssue({ curves: [bend, arc([0, 0], 5, 180, 180)] })).toBeUndefined();
  expect(profileIssue({ curves: [bend, arc([0, 0], 5, 180, -180)] })).toBe("degenerate");
  const partial = arc([0, 0], 5, 180, -90);
  expect(profileIssue({ curves: [bend, partial, ...chain(partial.to, bend.from)] })).toBe("degenerate");
});
