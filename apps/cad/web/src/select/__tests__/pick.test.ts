import { describe, expect, test } from "bun:test";
import type { ViewportPoint } from "@prism3d/shared/viewport";
import type { Point } from "../../engine/engine";
import { partsAt, pickAt } from "../pick";
import { drawn, hole, looking, partAt, partsOf, plate } from "./models";

const models = drawn([plate, hole]);
const [top, corner] = [looking("top"), looking("corner")];
const mouse = (x: number, y: number, pointer: ViewportPoint["pointer"] = "mouse") => ({ x, y, pointer });
/** The pointer a few pixels beside a point of the model. */
function beside(point: Point, right = 0, down = 0, sight = corner) {
  const [x, y] = sight.place(point);
  return mouse(x + right, y + down);
}

describe("what is under the pointer", () => {
  test("is the face in front, and nothing beside the model or through a hole", () => {
    expect(pickAt(models, top, mouse(300, 300))).toEqual(partAt(models, "face", topMiddle));
    expect(pickAt(models, top, mouse(500, 300))).toBeUndefined();
    expect(pickAt(models, top, mouse(150, 300))).toBeUndefined();
    expect(pickAt(models, corner, beside([15, 0, 5]))).toEqual(partAt(models, "face", [20, 0, 5]));
  });

  test("is an edge up to a few pixels away, on the model or beside it", () => {
    const front = partAt(models, "edge", [20, 0, 10]);
    expect(pickAt(models, top, mouse(300, 396))).toEqual(front);
    expect(pickAt(models, top, mouse(300, 404))).toEqual(front);
    expect(pickAt(models, top, mouse(300, 392))?.kind).toBe("face");
    expect(pickAt(models, top, mouse(300, 408))).toBeUndefined();
    const rim = partAt(models, "edge", [30, 10, 10]);
    expect(pickAt(models, top, mouse(542, 300))).toEqual(rim);
  });

  test("is a corner before the edges that meet there", () => {
    expect(pickAt(models, corner, beside([0, 0, 10], 2, 2))).toEqual(partAt(models, "corner", [0, 0, 10]));
    expect(pickAt(models, corner, beside([0, 0, 10], 7, 7))?.kind).not.toBe("corner");
  });

  test("is never something that the model hides", () => {
    // The back bottom edge and corner are behind the plate from here.
    expect(pickAt(models, corner, beside([10, 20, 0]))).toEqual(partAt(models, "face", topMiddle));
    expect(pickAt(models, corner, beside([0, 20, 0]))?.kind).toBe("face");
    // From above, an edge of the bottom lies right under one of the top.
    expect(pickAt(models, top, mouse(300, 400))).toEqual(partAt(models, "edge", [20, 0, 10]));
  });

  test("is farther away for a pen, and farther still for a finger", () => {
    const at = (y: number, pointer: ViewportPoint["pointer"]) => pickAt(models, top, mouse(300, y, pointer))?.kind;
    expect([at(407, "mouse"), at(407, "pen"), at(407, "touch")]).toEqual([undefined, "edge", "edge"]);
    expect([at(412, "pen"), at(412, "touch"), at(416, "touch")]).toEqual([undefined, "edge", undefined]);
  });

  test("is the nearer of two bodies, or the other when that one is hidden", () => {
    const lid = drawn([{ ...plate, id: "s_lids", z: 20 }], ["s_lids/1"]);
    const both = [...models, ...lid];
    expect(pickAt(both, top, mouse(300, 300))?.body).toBe("s_lids/1");
    const hidden = [...models, ...lid.map((model) => ({ ...model, isHidden: true }))];
    expect(pickAt(hidden, top, mouse(300, 300))?.body).toBe("s_plate/1");
  });

  test("is nothing on a model that came from a saved result", () => {
    const saved = models.map(({ id, mesh, isHidden }) => ({ id, mesh, isHidden }));
    expect(pickAt(saved, top, mouse(300, 300))).toBeUndefined();
  });

  test("a tool can pick the face at an edge, or refuse anything but an edge", () => {
    const frontMiddle = beside([20, 0, 5]);
    const topNearEdge = mouse(300, 396);
    expect(pickAt(models, top, topNearEdge, "face")).toEqual(partAt(models, "face", topMiddle));
    expect(pickAt(models, corner, frontMiddle, "edge")).toBeUndefined();
    expect(pickAt(models, top, topNearEdge, "edge")).toEqual(partAt(models, "edge", [20, 0, 10]));
    expect(pickAt(models, top, topNearEdge, "body")).toEqual({ body: "s_plate/1", kind: "body", index: 0 });
    expect(pickAt(models, top, topNearEdge, "corner")).toBeUndefined();
  });

  test("the menu offers faces along the entire line of sight, front to back", () => {
    const lid = drawn([{ ...plate, id: "s_lids", z: 20 }], ["s_lids/1"]);
    expect(partsAt([...models, ...lid], top, mouse(300, 300))).toEqual([
      partAt(lid, "face", [20, 10, 30]),
      partAt(lid, "face", [20, 10, 20]),
      partAt(models, "face", topMiddle),
      partAt(models, "face", [topMiddle[0], topMiddle[1], 0]),
    ]);
    expect(partsAt(models, top, mouse(300, 400))).toContainEqual(partAt(models, "edge", [20, 0, 10]));
    expect(partsAt(models, top, mouse(200, 400))).toContainEqual(partAt(models, "corner", [0, 0, 10]));
    expect(
      partsAt(
        models.map((model) => ({ ...model, isHidden: true })),
        top,
        mouse(300, 300),
      ),
    ).toEqual([]);
  });
});

/** The hole pulls the middle of the top away from the middle of the plate. */
const topMiddle: Point = (() => {
  const area = Math.PI * 16;
  return [(20 * 800 - 30 * area) / (800 - area), 10, 10];
})();

test("a round wall is found all the way around, whichever of its many triangles is there", () => {
  const post = drawn([{ id: "s_post", do: "join", x: 20, y: 10, radius: 9, height: 10 }], ["s_post/1"]);
  const wall = partAt(post, "face", [20, 10, 5]);
  for (let turn = 0; turn < 40; turn += 1) {
    const sight = looking("corner");
    const angle = -Math.PI / 3 + ((turn - 20) / 20) * 1.4;
    const point: Point = [20 + 8.99 * Math.cos(angle), 10 + 8.99 * Math.sin(angle), 5];
    expect(pickAt(post, sight, beside(point, 0, 0, sight))).toEqual(wall);
  }
});

test("the largest model that can be shown answers well within the time of one picture", () => {
  const across = 1000;
  const points = new Float32Array((across + 1) ** 2 * 3);
  const triangles = new Uint32Array(across * across * 6);
  for (let at = 0; at < (across + 1) ** 2; at += 1) {
    const [x, y] = [Math.floor(at / (across + 1)), at % (across + 1)];
    points.set([x / 25, y / 50, 5 + Math.sin(x / 30) * Math.cos(y / 30)], at * 3);
    if (x < across && y < across) {
      const next = at + across + 1;
      triangles.set([at, next, at + 1, at + 1, next, next + 1], (x * across + y) * 6);
    }
  }
  const faces = Array.from({ length: 4000 }, (_, face) => ({ face, first: face * 500, count: 500 }));
  const parts = { ...partsOf(models[0]), faces };
  const large = [{ id: "s_large/1", mesh: { points, triangles }, parts, isHidden: false }];
  const times = Array.from({ length: 30 }, (_, at) => {
    const start = performance.now();
    expect(pickAt(large, corner, mouse(300 + at * 5, 300))).toBeDefined();
    return performance.now() - start;
  });
  expect(times.toSorted((a, b) => a - b)[15]).toBeLessThan(16);
});
