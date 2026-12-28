import { expect, test } from "bun:test";
import { axes, fit as frameBounds, HOME, orbit, pan, projection, standardView, VIEWS, zoom } from "../camera";
import { type Bounds, bodyId, type ViewBody } from "../geometry";
import { Scene } from "../scene";

const body: ViewBody = {
  id: bodyId("part"),
  geometry: { points: new Float32Array([0, 0, 0, 30, 0, 1, 0, 20, 0]), triangles: new Uint32Array([0, 1, 2]) },
};

test("Fit frames only visible bounds, including mirrored and translated instances", () => {
  const scene = new Scene();
  expect(
    scene.replace([
      body,
      {
        ...body,
        id: bodyId("second"),
        transform: [
          [-1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
          [80, 5, 3],
        ],
      },
      {
        ...body,
        id: bodyId("hidden"),
        visible: false,
        transform: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
          [100, 0, 0],
        ],
      },
    ]),
  ).toBe("ready");
  expect(scene.retained.size).toBe(1);
  expect(scene.visible.map(({ id }) => id)).toEqual([body.id, bodyId("second")]);
  expect(scene.bounds).toEqual([
    [0, 0, 0],
    [80, 25, 4],
  ]);
  const top = standardView(HOME, "top");
  const fitted = frameBounds(
    top,
    scene.bounds ?? [
      [0, 0, 0],
      [0, 0, 0],
    ],
    [1000, 600],
    { left: 300, right: 100, bottom: 80 },
  );
  expect(fitted.target).toEqual([40, 12.5, 2]);
  expect(fitted.offset).toEqual([100, 40]);
  expect(fitted.scale).toBeCloseTo(6.375);
  const clip = projection(fitted, [1000, 600], scene.bounds);
  expect(clip[12]).toBeCloseTo(0.2);
  expect(clip[13]).toBeCloseTo(80 / 600);
});

test("a rejected draw snapshot never evicts the previous bodies", () => {
  const scene = new Scene();
  expect(scene.replace([body])).toBe("ready");
  const last = scene.visible;
  for (const geometry of [
    { points: new Float32Array() },
    { points: new Float32Array([0, 0, 0]) },
    { points: new Float32Array([NaN, 0, 0, 30, 0, 1, 0, 20, 0]) },
    { ...body.geometry, triangles: new Uint32Array([0, 3, 2]) },
  ])
    expect(scene.replace([{ ...body, geometry }])).toBe("invalid");
  expect(scene.replace([body, body])).toBe("invalid");
  expect(scene.replace([{ ...body, id: bodyId("") }])).toBe("invalid");
  expect(
    scene.replace([
      {
        ...body,
        transform: [
          [1, 0, 0],
          [0, 1, 0],
          [0, 0, 1],
          [Infinity, 0, 0],
        ],
      },
    ]),
  ).toBe("invalid");
  expect(scene.replace(new Array<ViewBody>(2_049).fill(body))).toBe("too-large");
  expect(scene.replace([{ ...body, geometry: { points: new Float32Array(18_000_009) } }])).toBe("too-large");
  expect(scene.visible).toBe(last);
  expect(scene.replace([{ ...body, geometry: { points: body.geometry.points } }])).toBe("ready");
  expect(scene.replace([])).toBe("ready");
  expect(scene.bounds).toBeNull();
});

test("standard axes stay upright and turning, panning and zooming do not edit world coordinates", () => {
  const expected = [
    [0, 0, 1],
    [0, -1, 0],
    [1, 0, 0],
    [0, 1, 0],
    [-1, 0, 0],
    [0, 0, -1],
  ];
  expect(
    VIEWS.slice(1).map((view) => axes(standardView(HOME, view).angles)[2].map((value) => Math.round(value) || 0)),
  ).toEqual(expected);
  const bounds: Bounds = [
    [-10, -15, 0],
    [10, 15, 0],
  ];
  const top = standardView(HOME, "top");
  const camera = frameBounds(top, bounds, [480, 300], { left: 700, right: 300 });
  const turned = orbit(camera, 80, 1000);
  expect(turned.target).toBe(camera.target);
  expect(turned.angles[1]).toBe(Math.PI / 2);
  expect(camera.offset).toEqual([0, 0]);
  expect(pan(camera, 10, -10).target[0]).toBeCloseTo(-10 / camera.scale);
  expect(zoom(camera, 2).scale).toBeCloseTo(camera.scale * 2);
  expect(zoom(camera, Infinity).scale).toBe(1e8);
  expect(zoom(camera, 0).scale).toBe(1e-8);
  expect(projection(camera, [480, 300], null).every(Number.isFinite)).toBe(true);
  expect(bounds).toEqual([
    [-10, -15, 0],
    [10, 15, 0],
  ]);
});
