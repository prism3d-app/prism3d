import { describe, expect, test } from "bun:test";
import type { TestStep } from "../../engine/__tests__/model";
import type { Point } from "../../engine/engine";
import { type Model, type Picked, wholeBody } from "../parts";
import { Selection } from "../selection";
import { drawn, hole, partAt, partsOf, plate, slot } from "./models";

function over(models: readonly Model[]) {
  const selection = new Selection();
  selection.follow(models);
  return selection;
}

const plain = (selection: Selection) => selection.picked.map(({ body, kind, index }) => ({ body, kind, index }));
const models = drawn([plate, hole]);
const front = partAt(models, "face", [20, 0, 5]);
const left = partAt(models, "face", [0, 10, 5]);
const edge = partAt(models, "edge", [20, 0, 10]);

describe("a click", () => {
  test("replaces what was selected, and beside the model clears it", () => {
    const selection = over(models);
    selection.click(front, false);
    selection.click(edge, false);
    expect(plain(selection)).toEqual([edge]);
    selection.click(undefined, false);
    expect(plain(selection)).toEqual([]);
  });

  test("with Shift adds a part or takes it out, and beside the model does nothing", () => {
    const selection = over(models);
    for (const part of [front, edge, left, edge, undefined]) selection.click(part, true);
    expect(plain(selection)).toEqual([front, left]);
    selection.clear();
    expect(plain(selection)).toEqual([]);
  });
});

test("Measure keeps one or two parts without Shift, and a third starts a new measurement", () => {
  const selection = over(models);
  selection.measure(true);
  expect(selection.measuring).toBe(true);
  expect(plain(selection)).toEqual([]);
  for (const part of [front, edge]) selection.click(part, false);
  expect(plain(selection)).toEqual([front, edge]);
  selection.add([left]);
  expect(plain(selection)).toEqual([front, edge]);
  selection.clickAgain(edge, false);
  expect(plain(selection)).toEqual([front, edge]);
  selection.click(edge, false);
  expect(plain(selection)).toEqual([front]);
  selection.click(edge, false);
  selection.click(left, false);
  expect(plain(selection)).toEqual([left]);
  selection.click(undefined, false);
  expect(plain(selection)).toEqual([]);
  selection.measure(false);
  expect(selection.measuring).toBe(false);
  expect(selection.allows("body")).toBe(true);
});

test("a body stands alone in Measure and replaces or is replaced by a shape pick", () => {
  const selection = over(models);
  const body = wholeBody(front.body);
  selection.click(body, false);
  selection.measure(true);
  expect(plain(selection)).toEqual([body]);
  selection.click(front, false);
  expect(plain(selection)).toEqual([front]);
  selection.click(edge, false);
  selection.click(body, false);
  expect(plain(selection)).toEqual([body]);
  selection.click(body, false);
  expect(plain(selection)).toEqual([]);
  selection.measure(false);
  selection.add([front, body]);
  selection.measure(true);
  expect(plain(selection)).toEqual([]);
});

test("an existing pair of parts stays selected when entering Measure", () => {
  const selection = over(models);
  selection.add([front, edge]);
  selection.measure(true);
  expect(plain(selection)).toEqual([front, edge]);
});

test("Measure does not pick an arbitrary pair from a larger selection", () => {
  const selection = over(models);
  selection.add([front, edge, left]);
  selection.measure(true);
  expect(plain(selection)).toEqual([]);
  selection.request("edge");
  selection.measure(false);
  expect(selection.wanted).toBe("edge");
});

describe("a double-click", () => {
  const round = (at: readonly Point[]): TestStep => ({
    id: "s_round",
    do: "round",
    radius: 2,
    edges: at.map((middle) => {
      const selection = over(drawn([plate]));
      selection.click(partAt(selection.models, "edge", middle), false);
      const [chosen] = selection.picked;
      if (!chosen || !("reference" in chosen)) throw new Error("It cannot be found again");
      return chosen.reference as Extract<TestStep, { do: "round" }>["edges"][number];
    }),
  });
  const upright: readonly Point[] = [
    [0, 0, 5],
    [40, 0, 5],
    [40, 20, 5],
    [0, 20, 5],
  ];

  test("selects the edges that run on without a bend, all the way around", () => {
    const selection = over(drawn([plate, round(upright)]));
    const start = partAt(selection.models, "edge", [20, 0, 10]);
    selection.click(start, false);
    selection.clickAgain(start, false);
    const [model] = selection.models;
    const heights = selection.picked.map(({ index }) => partsOf(model).topology.edges[index]?.centre[2]);
    expect(heights).toEqual(Array.from({ length: 8 }, () => 10));
  });

  test("stops at a bend, and with Shift keeps the rest", () => {
    const selection = over(drawn([plate, round(upright.slice(0, 1))]));
    const { models: all } = selection;
    const other = partAt(all, "edge", [40, 10, 0]);
    const start = partAt(all, "edge", [21, 0, 10]);
    selection.click(other, false);
    selection.click(start, true);
    selection.clickAgain(start, true);
    expect(selection.picked).toHaveLength(4);
    expect(plain(selection)).toContainEqual(other);
  });

  test("does no more than a click on a face or beside the model", () => {
    const selection = over(models);
    selection.click(front, true);
    selection.clickAgain(front, true);
    selection.clickAgain(undefined, false);
    expect(plain(selection)).toEqual([front]);
  });
});

describe("when the model is built again", () => {
  function afterwards(part: Picked, steps: readonly TestStep[]) {
    const selection = over(models);
    selection.point(part);
    selection.click(part, false);
    const next = drawn(steps);
    selection.follow(next);
    expect(selection.pointed).toBeUndefined();
    return { next, picked: plain(selection) };
  }
  const longer = { ...plate, width: 70 } as const;

  test("the same parts stay selected, wherever they are now", () => {
    const { next, picked } = afterwards(edge, [longer, hole]);
    expect(picked).toEqual([partAt(next, "edge", [35, 0, 10])]);
  });

  test("a part that is gone, or is in pieces, is let go of", () => {
    const wall = partAt(models, "face", [30, 10, 5]);
    expect(afterwards(wall, [plate]).picked).toEqual([]);
    expect(afterwards(edge, [plate, hole, slot]).picked).toEqual([]);
    expect(afterwards(left, [plate, hole, slot]).picked).toHaveLength(1);
  });

  test("it is followed from each result to the next", () => {
    const selection = over(models);
    selection.click(front, false);
    for (const width of [50, 60, 70]) selection.follow(drawn([{ ...plate, width }, hole]));
    expect(plain(selection)).toEqual([partAt(selection.models, "face", [35, 0, 5])]);
  });

  test("what is on a body that did not change is kept as it is", () => {
    const lid = drawn([{ ...plate, id: "s_lids", z: 20 }], ["s_lids/1"]);
    const selection = over([...models, ...lid]);
    const top = partAt(lid, "edge", [20, 0, 30]);
    selection.click(top, false);
    selection.follow([...drawn([longer]), ...lid]);
    expect(plain(selection)).toEqual([top]);
  });
});

test("a body that is hidden takes its parts out of the selection", () => {
  const selection = over(models);
  selection.click(front, false);
  selection.follow(models.map((model) => ({ ...model, isHidden: true })));
  selection.follow(models);
  expect(plain(selection)).toEqual([]);
});

test("pointing says when it is at another part", () => {
  const selection = over(models);
  const said = [front, { ...front }, edge, undefined, undefined].map((part) => selection.point(part));
  expect(said).toEqual([true, false, true, true, false]);
});

test("a tool keeps only its kind and each click toggles one part", () => {
  const selection = over(models);
  selection.click(front, false);
  selection.click(edge, true);
  selection.request("edge");
  expect(plain(selection)).toEqual([edge]);
  expect(selection.point(front)).toBe(false);
  selection.click(front, false);
  selection.click(undefined, false);
  expect(plain(selection)).toEqual([edge]);
  selection.clickAgain(edge, false);
  expect(plain(selection)).toEqual([]);
  selection.click(edge, false);
  selection.request(undefined);
  selection.click(front, false);
  expect(plain(selection)).toEqual([front]);
});

test("adding a box keeps prior parts and does not take out anything already in the box", () => {
  const selection = over(models);
  selection.click(front, false);
  selection.add([edge, edge, front, { ...edge, index: -1 }]);
  expect(plain(selection)).toEqual([front, edge]);
});

test("selecting a whole body follows its ID until it is hidden or removed", () => {
  const selection = over(models);
  const body = wholeBody("s_plate/1");
  selection.click(body, false);
  selection.follow(drawn([{ ...plate, width: 60 }, hole]));
  expect(plain(selection)).toEqual([body]);
  selection.follow([]);
  expect(plain(selection)).toEqual([]);
  selection.follow(models.map((model) => ({ ...model, isHidden: true })));
  selection.click(body, false);
  expect(plain(selection)).toEqual([]);
});
