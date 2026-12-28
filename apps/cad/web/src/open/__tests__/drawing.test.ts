import { expect, test } from "bun:test";
import type { Mesh } from "@prism3d/shared/cad/result";
import type { BuiltBody } from "../../build/builder";
import { DrawPublication, DrawStore, standaloneDrawing } from "../drawing";

const mesh: Mesh = {
  points: new Float32Array([0, 0, 0, 25, 0, 0, 0, 20, 0]),
  triangles: new Uint32Array([0, 1, 2]),
};
const first = { id: "s_first/1", mesh };
const second = { id: "s_second/1", mesh: { ...mesh } };

test("a standalone repair drawing also refuses scenes over the body budget", () => {
  const body: BuiltBody = {
    id: first.id,
    topology: { faces: [], edges: [], corners: [] },
    drawing: { mesh, faces: [], forms: [], lines: { points: new Float32Array(), edges: [], smooth: [] } },
  };
  const many = Array.from({ length: 2049 }, (_, index) => ({ ...body, id: `s_body/${index + 1}` }));
  expect(standaloneDrawing(many)).toEqual({ type: "drawn", status: "too-large" });
});

test("draw updates only copy replaced meshes and retain the stable identity of unchanged bodies", () => {
  const publisher = new DrawPublication();
  const store = new DrawStore();
  const receive = (...bodies: (typeof first)[]) => store.receive(structuredClone(publisher.next(bodies)));
  receive(first, second);
  expect(store.status).toBe("ready");
  const [left, right] = store.bodies;
  expect(left?.geometry.points).toEqual(first.mesh.points);
  expect(left?.geometry.points).not.toBe(first.mesh.points);
  expect(publisher.next([first, second])).toBeUndefined();
  expect(publisher.next([first, second])).toBeUndefined();

  const larger = { ...second, mesh: { ...mesh, points: new Float32Array([0, 0, 0, 30, 0, 0, 0, 20, 0]) } };
  receive(first, larger);
  expect(store.bodies[0]).toBe(left);
  expect(store.bodies[1]?.id).toBe(right?.id);
  expect(store.bodies[1]?.geometry.points[3]).toBe(30);
  receive(larger);
  expect(store.bodies.map(({ id }) => String(id))).toEqual([second.id]);
  store.clear();
  expect(store.bodies).toEqual([]);
});

test("a hidden body is only marked, and stays hidden through rebuilds until it is shown", () => {
  const publisher = new DrawPublication();
  const store = new DrawStore();
  const receive = (...bodies: (typeof first)[]) => store.receive(publisher.next(bodies));
  const visible = () => store.bodies.map((body) => body.visible !== false);
  receive(first, second);
  const drawn = store.bodies;
  store.setHidden(second.id, true);
  expect(visible()).toEqual([true, false]);
  expect(store.bodies).toBe(store.bodies);
  expect(store.bodies[0]).toBe(drawn[0]);
  expect(store.bodies[1]?.geometry).toBe(drawn[1]?.geometry);
  receive(first, { ...second, mesh: { ...mesh } });
  expect(visible()).toEqual([true, false]);
  receive(first);
  expect(visible()).toEqual([true]);
  receive(first, second);
  expect(visible()).toEqual([true, false]);
  store.setHidden(second.id, false);
  expect(visible()).toEqual([true, true]);
});

test("a new worker can publish an empty result over a prior drawing after a retry", () => {
  const store = new DrawStore();
  store.receive(new DrawPublication().next([first]));
  expect(store.bodies).toHaveLength(1);
  const restarted = new DrawPublication();
  const empty: readonly (typeof first)[] = [];
  store.receive(restarted.next(empty));
  expect(store.bodies).toHaveLength(0);
  expect(restarted.next(empty)).toBeUndefined();
});

test("two saved bodies with the same mesh share one draw geometry after delivery", () => {
  const store = new DrawStore();
  const publication = new DrawPublication();
  store.receive(structuredClone(publication.next([first, { ...second, mesh }])));
  expect(store.bodies).toHaveLength(2);
  expect(store.bodies[0]?.geometry).toBe(store.bodies[1]?.geometry);
});

test("malformed packets keep the prior drawing; a known oversized result clears it and can recover", () => {
  const publisher = new DrawPublication();
  const store = new DrawStore();
  store.receive(publisher.next([first]));
  const retained = store.bodies;
  for (const bodies of [
    [null],
    [{ id: "not a body" }],
    [{ id: second.id }],
    [first, first],
    [{ ...first, mesh: {} }],
  ]) {
    store.receive({ type: "drawn", status: "ready", bodies });
    expect(store.status).toBe("invalid");
    expect(store.bodies).toBe(retained);
  }
  store.receive({ type: "drawn", status: "ready", bodies: null });
  expect(store.status).toBe("invalid");
  const many = Array.from({ length: 2049 }, (_, i) => ({ id: `s_${i}/1`, mesh }));
  store.receive(publisher.next(many));
  expect(store.status).toBe("too-large");
  expect(publisher.next([...many])).toBeUndefined();
  expect(store.bodies).toHaveLength(0);
  store.receive(publisher.next([first]));
  expect(store.status).toBe("ready");
  expect(store.bodies[0]?.geometry.points).toEqual(retained[0]?.geometry.points);
});
