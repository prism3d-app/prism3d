import { describe, expect, test } from "bun:test";
import { readReference } from "../../design/references";
import { type Part, referenceTo } from "../find";
import type { Point } from "../topology";
import { type Box, build, engine, type Kind, locate, type Model, partsIn, pick, Refused, type TestStep } from "./model";

const plate = (size: Partial<Box> = {}): TestStep => ({
  id: "s_plate",
  do: "join",
  x: 0,
  y: 0,
  width: 40,
  depth: 20,
  height: 10,
  ...size,
});
/** A slot across the plate, 4 mm deep unless the size says otherwise. It leaves the top in two pieces. */
const slot = (size: Partial<Box> = {}, id = "s_slot"): TestStep => ({
  id,
  do: "cut",
  x: 15,
  y: -1,
  width: 10,
  depth: 22,
  z: 6,
  height: 10,
  ...size,
});

describe("a part is found again", () => {
  const whole = build([plate()]);
  const split = build([plate(), slot()]);

  test("after the part is resized", () => {
    const larger = build([plate({ width: 90, depth: 33, height: 5 })]);
    expect(locate(larger, pick(whole, "face", [20, 10, 10]))).toEqual([45, 16.5, 5]);
    expect(locate(larger, pick(whole, "edge", [20, 0, 10]))).toEqual([45, 0, 5]);
    expect(locate(larger, pick(whole, "corner", [40, 20, 10]))).toEqual([90, 33, 5]);
  });

  test("when it is one piece of something a cut left in two", () => {
    const moved = build([plate({ width: 100 }), slot({ x: 70 })]);
    expect(locate(moved, pick(split, "face", [7.5, 10, 10]))).toEqual([35, 10, 10]);
    expect(locate(moved, pick(split, "face", [32.5, 10, 10]))).toEqual([90, 10, 10]);
    expect(locate(moved, pick(split, "edge", [7.5, 0, 10]))).toEqual([35, 0, 10]);
    expect(locate(moved, pick(split, "edge", [32.5, 20, 10]))).toEqual([90, 20, 10]);
  });

  test("when the cut that split it is removed", () => {
    expect(locate(whole, pick(split, "face", [7.5, 10, 10]))).toEqual([20, 10, 10]);
  });

  test("when other steps change places or come between", () => {
    const hole: TestStep = { id: "s_hole", do: "cut", x: 5, y: 5, z: -1, radius: 2, height: 20 };
    const edge = pick(build([plate(), slot(), hole]), "edge", [7.5, 0, 10]);
    expect(locate(build([plate(), hole, slot()]), edge)).toEqual([7.5, 0, 10]);
    expect(locate(split, edge)).toEqual([7.5, 0, 10]);
    const rim = pick(build([plate(), hole]), "edge", [5, 5, 10]);
    expect(locate(build([hole, plate()].reverse().concat(slot())), rim)).toEqual([5, 5, 10]);
  });

  test("when the cut leaves two bodies", () => {
    const apart = build([plate(), slot({ z: -1, height: 20 })]);
    expect(apart.bodies).toHaveLength(2);
    expect(locate(apart, pick(split, "face", [32.5, 10, 10]))).toEqual([32.5, 10, 10]);
  });

  test("by its place, when nothing it touches tells it from the other", () => {
    // A cut along the side of a round post leaves two straight edges between the same two faces.
    const post = (radius: number, x: number) =>
      build([
        { id: "s_post", do: "join", x: 0, y: 0, radius, height: 10 },
        { id: "s_flat", do: "cut", x, y: -50, width: 50, depth: 100, z: -1, height: 20 },
      ]);
    const edge = pick(post(5, 3), "edge", [3, 4, 5]);
    expect(edge).toMatchObject({ place: [2, 0, 1, 0] });
    expect(locate(post(10, 6), edge)).toEqual([6, 8, 5]);
    expect(locate(post(10, 60), edge)).toBe("missing");
  });
});

describe("a part is not swapped for another", () => {
  const split = build([plate(), slot()]);
  const left = pick(split, "face", [7.5, 10, 10]);

  test("when its own piece is gone and only the other is left", () => {
    expect(locate(build([plate(), slot({ x: -1, width: 26 })]), left)).toBe("missing");
  });

  test("when everything its own piece touched is gone too", () => {
    expect(locate(build([plate(), slot({ x: -1, width: 26, z: -1, height: 20 })]), left)).toBe("missing");
  });

  test("when a piece touches only some of what it did", () => {
    const two = build([plate(), slot({ x: 10, width: 5 }, "s_one1"), slot({ x: 25, width: 5 }, "s_two2")]);
    const middle = pick(two, "face", [20, 10, 10]);
    // The slots change places, and a shallow cut takes the right end. Only the left end still touches one of the walls.
    const swapped = [slot({ x: 25, width: 5 }, "s_one1"), slot({ x: 10, width: 5 }, "s_two2")];
    const after = build([plate(), ...swapped, slot({ x: 28, width: 20, z: 8 }, "s_end1")]);
    expect(locate(after, middle)).toBe("ambiguous");
  });

  test("when one of two that only their place told apart is gone", () => {
    const post: TestStep = { id: "s_post", do: "join", x: 0, y: 0, radius: 5, height: 10 };
    const flat: TestStep = { id: "s_flat", do: "cut", x: 3, y: -50, width: 50, depth: 100, z: -1, height: 20 };
    const half: TestStep = { id: "s_half", do: "cut", x: -50, y: -50, width: 100, depth: 50, z: -1, height: 20 };
    const edge = pick(build([post, flat]), "edge", [3, -4, 5]);
    expect(edge).toMatchObject({ place: [2, 0, 0, 0] });
    expect(locate(build([post, flat, half]), edge)).toBe("missing");
  });

  test("when it was whole and is now in pieces", () => {
    const whole = build([plate()]);
    expect(locate(split, pick(whole, "face", [20, 10, 10]))).toBe("ambiguous");
    expect(locate(split, pick(whole, "edge", [20, 0, 10]))).toBe("ambiguous");
  });

  test("when the step it came from is gone", () => {
    const boss: TestStep = { id: "s_boss", do: "join", x: 5, y: 5, width: 5, depth: 5, z: 10, height: 5 };
    const top = pick(build([plate(), boss]), "face", [7.5, 7.5, 15]);
    expect(locate(build([plate()]), top)).toBe("missing");
    const same: TestStep = { ...boss, id: "s_other" };
    expect(locate(build([plate(), same]), top)).toBe("missing");
  });
});

describe("rounding", () => {
  const split = build([plate(), slot()]);
  const edge = pick(split, "edge", [7.5, 0, 10]);
  const round = (edges = [edge], radius = 1): TestStep => ({ id: "s_round", do: "round", edges, radius });

  test("follows its edge when the part changes", () => {
    const steps = [plate({ width: 60 }), slot({ x: 30 }), round()];
    const before = build(steps.slice(0, 2));
    const after = build(steps);
    const [body] = after.bodies;
    const [old] = before.bodies;
    if (!body || !old) throw new Error("Nothing was built");
    // What rounding a square edge of this length takes away.
    expect(engine.volume(old) - engine.volume(body)).toBeCloseTo(30 * (1 - Math.PI / 4), 3);
    expect(partsIn(after, "edge").some(({ centre }) => centre.map(rounded).join() === "15,0,9")).toBe(true);
  });

  test("fails when its edge is lost, and does not round another", () => {
    expect(() => build([plate(), slot({ x: -1, width: 26 }), round()])).toThrow(
      new Refused({ ok: false, reason: "missing" }),
    );
  });

  test("makes faces that can be picked and found again", () => {
    const made = pick(build([plate(), slot(), round()]), "face", arcMiddle(15));
    expect(made).toMatchObject({ face: "s_round/round/edge_1" });
    expect(locate(build([plate(), slot({ x: 25 }), round()]), made)).toEqual(arcMiddle(25).map(rounded) as never);
  });

  test("names the faces where three roundings meet", () => {
    const whole = build([plate()]);
    const three = (
      [
        [20, 0, 10],
        [0, 10, 10],
        [0, 0, 5],
      ] as const
    ).map((centre) => pick(whole, "edge", centre));
    const names = build([plate(), round(three)]).topologies[0]?.faces.flatMap((face) => face.names) ?? [];
    expect(names.filter((name) => name.startsWith("s_round/")).sort()).toEqual([
      "s_round/blend",
      "s_round/round/edge_1",
      "s_round/round/edge_2",
      "s_round/round/edge_3",
    ]);
  });
});

const rounded = (value: number) => Math.round(value * 1e4) / 1e4;
/** The middle of a quarter round of 1 mm along the front top edge, from the left end to x. */
const arcMiddle = (x: number): Point => [x / 2, 1 - 2 / Math.PI, 9 + 2 / Math.PI];

/** The same numbers every run, so that a failure can be repeated. */
function numbers(seed: number) {
  let state = seed;
  return (from: number, to: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return from + Math.floor((state / 2_147_483_647) * (to - from + 1));
  };
}

describe("after random edits", () => {
  interface Slot {
    readonly id: string;
    readonly x: number;
    readonly width: number;
  }
  interface Sizes {
    readonly width: number;
    readonly slots: readonly Slot[];
  }
  const ids = ["s_one1", "s_two2", "s_three3"];
  type Numbers = ReturnType<typeof numbers>;

  /** Slots from left to right with room between them. The first or last can take the end of the plate with it. */
  function sizes(next: Numbers, order: readonly string[]): Sizes {
    let x = next(0, 4) === 0 ? -1 : next(2, 8);
    const slots = order.map((id) => {
      const width = next(2, 6);
      const made = { id, x, width };
      x += width + next(2, 9);
      return made;
    });
    return { width: Math.max(1, next(0, 4) === 0 ? x - 3 : x + next(0, 9)), slots };
  }

  const make = ({ width, slots }: Sizes, order: readonly number[]) =>
    build([plate({ width }), ...order.flatMap((at) => slots[at] ?? []).map(({ id, ...size }) => slot(size, id))]);

  /** Whether each slot is to the left of a place on the plate. Worked out from the sizes, with no help from names. */
  const sideOf = ({ slots }: Sizes, [x]: Point) => new Map(slots.map((cut) => [cut.id, cut.x + cut.width / 2 < x]));

  function shuffled(next: Numbers, count: number) {
    const left = Array.from({ length: count }, (_, at) => at);
    return Array.from({ length: count }, () => left.splice(next(0, left.length - 1), 1)[0] ?? 0);
  }

  function round(seed: number) {
    const next = numbers(seed);
    const before = sizes(next, ids.slice(0, next(1, 3)));
    const kept = before.slots.map(({ id }) => id).filter(() => next(0, 3) > 0);
    const after = sizes(next, kept);
    return { before, after, from: make(before, shuffled(next, 3)), to: make(after, shuffled(next, 3)) };
  }

  /** The top of the plate, and the edges along its front and back: everything a slot leaves in pieces. */
  function pieces(model: Model, kind: Kind, height = 10) {
    return partsIn(model, kind).filter(
      ({ centre: [, y, z] }) => z === height && (kind === "face" || y === 0 || y === 20),
    );
  }

  /** What a piece reaches on each side: the nearest cut that is there, or the end of the plate. */
  function endsOf(plate: Sizes, piece: Point) {
    const sides = [...sideOf(plate, piece)];
    const left = sides.filter(([, isLeft]) => isLeft).at(-1)?.[0] ?? "left end";
    const right = sides.find(([, isLeft]) => !isLeft)?.[0] ?? "right end";
    return [`${left} on the left`, `${right} on the right`];
  }

  const isOnSameSides = (before: ReadonlyMap<string, boolean>, after: ReadonlyMap<string, boolean>) =>
    [...after].every(([id, side]) => before.get(id) === side);

  function verdictOnWhole(count: number, now: ReturnType<typeof locate>) {
    if (count === 1) return typeof now === "string" ? "given up" : "found";
    return typeof now === "string" ? "lost" : "wrong";
  }

  function verdict({ before, after, from, to }: ReturnType<typeof round>, kind: Kind, piece: Part & { centre: Point }) {
    const reference = referenceTo(from.topologies, kind, piece);
    if (!reference) throw new Error("A piece could not be picked");
    // It is saved as text in between.
    const saved = readReference(JSON.parse(JSON.stringify(reference)));
    expect(saved).toStrictEqual(reference);
    const now = locate(to, reference);
    const alike = (model: Model) =>
      pieces(model, kind).filter(({ centre }) => kind === "face" || centre[1] === piece.centre[1]);
    // It was the whole face or edge, so it is that one as long as it stays whole.
    if (alike(from).length === 1) return verdictOnWhole(alike(to).length, now);
    if (typeof now !== "string") {
      const isSame = isOnSameSides(sideOf(before, piece.centre), sideOf(after, now));
      return isSame && (kind === "face" || now[1] === piece.centre[1]) ? "found" : "wrong";
    }
    const ends = endsOf(before, piece.centre);
    const isThere = alike(to).some(({ centre }) => endsOf(after, centre).join() === ends.join());
    return isThere ? "given up" : "lost";
  }

  test("a piece is found on the same side of every cut, or refused when it is no longer there", () => {
    const seen = { found: 0, lost: 0, wrong: 0, "given up": 0 };
    for (let seed = 1; seed <= 150; seed += 1) {
      const edit = round(seed);
      for (const kind of ["face", "edge"] as const) {
        for (const piece of pieces(edit.from, kind)) seen[verdict(edit, kind, piece)] += 1;
      }
    }
    expect(seen).toMatchObject({ wrong: 0, "given up": 0 });
    // Both answers have to come up often for this to prove anything.
    expect(Math.min(seen.found, seen.lost)).toBeGreaterThan(50);
  }, 60_000);
});
