import { describe, expect, test } from "bun:test";
import { arcCurve } from "../arc";
import { type Body, type Curve, EngineFailure, type Plane } from "../engine";
import { circle, engine, rectangle } from "./model";

const box = (step: string, x: number, width = 10, z = 0) =>
  engine.extrude(step, rectangle({ x, y: 0, width, depth: 10, z }), 10);
const namesOf = (body: Body) =>
  engine
    .topology(body)
    .faces.flatMap(({ names }) => names)
    .sort();
const total = (bodies: readonly Body[]) => bodies.reduce((sum, body) => sum + engine.volume(body), 0);

describe("extruding", () => {
  test("names both ends and the wall of each line", () => {
    const names = ["s_box1/end", "s_box1/side/back", "s_box1/side/front", "s_box1/side/left", "s_box1/side/right"];
    expect(namesOf(box("s_box1", 0))).toEqual([...names, "s_box1/start"]);
    expect(namesOf(engine.extrude("s_post", circle(0, 0, 5), 10))).toEqual([
      "s_post/end",
      "s_post/side/round",
      "s_post/start",
    ]);
  });

  test.each([[180], [-270]])(
    "extrudes an exact %s-degree arc and chord and keeps both side names on rebuild",
    (sweep) => {
      const arc = arcCurve("bend", [4, 9], 5, 0, sweep);
      if (!arc) throw new Error("Expected a usable arc");
      const chord: Curve = { kind: "line", item: "chord", from: arc.to, to: arc.from };
      const area = sweep === 180 ? (25 * Math.PI) / 2 : (25 * (1.5 * Math.PI + 1)) / 2;
      const solids = [
        { body: engine.extrude("s_segment", { plane: "xy", offset: 0, curves: [arc, chord] }, 4), depth: 4 },
        { body: engine.extrude("s_segment", { plane: "xz", offset: 2, curves: [chord, arc] }, -7), depth: 7 },
      ];
      for (const { body, depth } of solids) {
        expect(engine.volume(body)).toBeCloseTo(area * depth, 6);
        expect(namesOf(body)).toEqual([
          "s_segment/end",
          "s_segment/side/bend",
          "s_segment/side/chord",
          "s_segment/start",
        ]);
        const { faces } = engine.topology(body);
        const bend = faces.findIndex(({ names }) => names.includes("s_segment/side/bend"));
        const flat = faces.findIndex(({ names }) => names.includes("s_segment/side/chord"));
        expect(engine.radius({ body, kind: "face", index: bend })).toBeCloseTo(5, 8);
        expect(engine.faceArea({ body, kind: "face", index: flat })).toBeCloseTo(
          depth * (sweep === 180 ? 10 : 5 * Math.SQRT2),
          8,
        );
      }
    },
  );

  const middles: readonly [Plane, readonly number[]][] = [
    ["xy", [5, 10, 6]],
    ["xz", [5, -6, 10]],
    ["yz", [6, 5, 10]],
  ];
  test.each(middles)("goes along the direction of the %s plane, from its offset", (plane, middle) => {
    const profile = { ...rectangle({ x: 0, y: 0, width: 10, depth: 20 }), plane, offset: 4 };
    const body = engine.extrude("s_box1", profile, 4);
    expect(engine.volume(body)).toBeCloseTo(800, 6);
    for (const [axis, at] of engine.centre(body).entries()) expect(at).toBeCloseTo(middle[axis] ?? Number.NaN, 6);
  });

  test("goes the other way for a negative distance", () => {
    const down = engine.extrude("s_box1", rectangle({ x: 0, y: 0, width: 10, depth: 10 }), -4);
    expect(engine.volume(down)).toBeCloseTo(400, 6);
    expect(engine.centre(down)[2]).toBeCloseTo(-2, 6);
  });
});

describe("combining", () => {
  const a = box("s_aaaa", 0);
  const b = box("s_bbbb", 6);
  test.each([
    ["join", 1_600],
    ["cut", 600],
    ["keep", 400],
  ] as const)("%s gives the right volume, and every face keeps a name", (how, volume) => {
    const made = engine.combine(how, a, b);
    expect(total(made)).toBeCloseTo(volume, 6);
    for (const body of made) for (const { names } of engine.topology(body).faces) expect(names).not.toEqual([]);
  });

  test("leaves the bodies it was given as they were", () => {
    engine.combine("cut", a, b);
    expect([engine.volume(a), engine.volume(b)].map(Math.round)).toEqual([1_000, 1_000]);
  });

  test("gives nothing when nothing is left", () => {
    expect(engine.combine("keep", a, box("s_far1", 50))).toEqual([]);
  });

  test("gives a face both names when two steps made it together", () => {
    const [body] = engine.combine("keep", a, box("s_same", 0));
    const top = body && engine.topology(body).faces.find(({ centre }) => centre[2] === 10);
    expect(top?.names.toSorted()).toEqual(["s_aaaa/end", "s_same/end"]);
  });
});

describe("drawing", () => {
  test("covers every face once, with triangles that close around the body", () => {
    const [body] = engine.combine("cut", box("s_aaaa", 0), engine.extrude("s_hole", circle(5, 5, 2), 10));
    if (!body) throw new Error("Nothing was left");
    const { mesh, faces } = engine.draw(body, 0.01);
    expect(faces.map(({ face }) => face).sort()).toEqual(engine.topology(body).faces.map((_, at) => at));
    expect(faces.reduce((sum, { count }) => sum + count, 0)).toBe(mesh.triangles.length / 3);
    expect(enclosed(mesh)).toBeCloseTo(engine.volume(body), -1);
  });
});

describe("the parts of a drawing", () => {
  const plate = engine.extrude("s_box1", rectangle({ x: 0, y: 0, width: 20, depth: 20 }), 10);
  const [drilled] = engine.combine("cut", plate, engine.extrude("s_hole", circle(12, 12, 2, -1), 20));
  if (!drilled) throw new Error("Nothing was left");
  const upright = engine.topology(drilled).edges.findIndex(({ centre }) => centre.join() === "0,0,5");
  const body = engine.round("s_round", drilled, [{ item: "edge_1", edge: upright }], 3);
  const { edges, faces } = engine.topology(body);
  const { forms, lines, mesh } = engine.draw(body, 0.02);

  test("say what each face is like, and which way a flat one looks", () => {
    const form = (name: string) => forms[faces.findIndex(({ names }) => names.includes(name))];
    expect(form("s_box1/end")).toEqual({ kind: "flat", normal: [0, 0, 1] });
    expect(form("s_box1/start")).toMatchObject({ kind: "flat", normal: [0, 0, -1] });
    expect(form("s_box1/side/front")).toMatchObject({ kind: "flat", normal: [0, -1, 0] });
    expect(form("s_hole/side/round")).toEqual({ kind: "hole" });
    expect(form("s_round/round/edge_1")).toEqual({ kind: "round" });
  });

  test("draw every edge along the triangles", () => {
    const corners = new Set<string>();
    for (let at = 0; at < mesh.points.length; at += 3) corners.add(mesh.points.subarray(at, at + 3).join());
    expect(lines.edges).toHaveLength(edges.length);
    for (let at = 0; at < lines.points.length; at += 3)
      expect(corners.has(lines.points.subarray(at, at + 3).join())).toBe(true);
    const straight = edges.findIndex(({ centre }) => centre.join() === "20,0,5");
    const { first = 0, count } = lines.edges[straight] ?? {};
    expect(count).toBe(1);
    expect([...lines.points.subarray(first * 6, first * 6 + 6)].sort()).toEqual([0, 0, 0, 10, 20, 20].sort());
    const rim = edges.findIndex(({ centre }) => centre.map(Math.round).join() === "12,12,10");
    expect(lines.edges[rim]?.count).toBeGreaterThan(8);
  });

  test("say where an edge runs on without a bend", () => {
    const near = ([x, y, z]: readonly number[]) =>
      edges.findIndex(({ centre }) => {
        const [a, b, c] = centre;
        return Math.hypot(a - (x ?? 0), b - (y ?? 0), c - (z ?? 0)) < 0.5;
      });
    const arc = near([1.1, 1.1, 10]);
    expect(lines.smooth[arc]?.toSorted()).toEqual([near([11.5, 0, 10]), near([0, 11.5, 10])].toSorted());
    expect(lines.smooth[near([20, 10, 10])]).toEqual([]);
    expect(lines.smooth[near([12, 12, 10])]).toEqual([]);
  });
});

/** The volume inside the triangles. It is wrong when one is missing or faces the wrong way. */
function enclosed({ points, triangles }: { points: Float32Array; triangles: Uint32Array }) {
  const at = (corner: number) => [0, 1, 2].map((axis) => points[(triangles[corner] ?? 0) * 3 + axis] ?? Number.NaN);
  let sum = 0;
  for (let corner = 0; corner < triangles.length; corner += 3) {
    const [[a = 0, b = 0, c = 0], [d = 0, e = 0, f = 0], [g = 0, h = 0, i = 0]] = [
      at(corner),
      at(corner + 1),
      at(corner + 2),
    ] as [number[], number[], number[]];
    sum += (a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)) / 6;
  }
  return sum;
}

describe("a shape that cannot be made", () => {
  test("says which edges were too much to round", () => {
    const body = box("s_box1", 0);
    const failure = (() => {
      try {
        return engine.round("s_round", body, [{ item: "edge_1", edge: 0 }], 50);
      } catch (error) {
        return error;
      }
    })();
    expect(failure).toBeInstanceOf(EngineFailure);
    expect(failure).toMatchObject({ reason: "impossible", items: ["edge_1"] });
    expect(engine.volume(body)).toBeCloseTo(1_000, 6);
  });

  const { curves, ...plane } = rectangle({ x: 0, y: 0, width: 10, depth: 10 });
  const line = (item: string, from: readonly [number, number], to: readonly [number, number]) =>
    ({ item, kind: "line", from, to }) as const;
  const outlines: readonly [string, readonly Curve[], number][] = [
    ["is not closed", curves.slice(1), 5],
    ["is empty", [], 5],
    ["is one line", curves.slice(0, 1), 5],
    ["mixes a circle with lines", [...circle(5, 5, 2).curves, ...curves.slice(1)], 5],
    [
      "crosses itself",
      [
        line("a", [0, 0], [10, 10]),
        line("b", [10, 10], [10, 0]),
        line("c", [10, 0], [0, 10]),
        line("d", [0, 10], [0, 0]),
      ],
      5,
    ],
    ["is not made any thicker", curves, 0],
  ];
  test.each(outlines)("is refused when an outline %s", (_name, given, distance) => {
    expect(() => engine.extrude("s_open", { ...plane, curves: given }, distance)).toThrow(EngineFailure);
  });
});

test("a released body cannot be used again", () => {
  const body = box("s_box1", 0);
  engine.release(body);
  expect(() => engine.volume(body)).toThrow("released");
});

describe("writing a file", () => {
  const fine = { linear: 0.01, angular: 0.1 };
  const coarse = { linear: 0.5, angular: 0.8 };
  const round = () => engine.extrude("s_post", circle(0, 0, 5), 10);

  test("finer detail gives more triangles and a volume nearer the exact one", () => {
    const body = round();
    const [rough, smooth] = [coarse, fine].map((detail) => engine.mesh(body, detail));
    expect(smooth?.triangles.length).toBeGreaterThan(rough?.triangles.length ?? 0);
    const exact = 250 * Math.PI;
    const off = (mesh: typeof rough) =>
      Math.abs(enclosed(mesh ?? { points: new Float32Array(), triangles: new Uint32Array() }) - exact);
    expect(off(smooth)).toBeLessThan(off(rough));
    expect(off(smooth)).toBeLessThan(exact / 1000);
  });

  test("STEP text holds every chosen solid, in millimetres", () => {
    const text = engine.step([box("s_a", 0), box("s_b", 20)]);
    expect(text.startsWith("ISO-10303-21;")).toBe(true);
    expect((text.match(/MANIFOLD_SOLID_BREP\(/g) ?? []).length).toBe(2);
    expect(/SI_UNIT\(\s*\.MILLI\.\s*,\s*\.METRE\.\s*\)/.test(text)).toBe(true);
    expect((engine.step([box("s_a", 0)]).match(/MANIFOLD_SOLID_BREP\(/g) ?? []).length).toBe(1);
  });

  test("a released body cannot be written", () => {
    const body = round();
    engine.release(body);
    expect(() => engine.mesh(body, fine)).toThrow("released");
    expect(() => engine.step([body])).toThrow("released");
  });
});
