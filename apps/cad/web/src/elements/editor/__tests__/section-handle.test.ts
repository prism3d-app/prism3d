import { afterEach, expect, test } from "bun:test";
import { sightOf } from "@prism3d/shared/viewport";
import { fireEvent, within } from "@testing-library/dom";
import { render } from "lit";
import { standardSection } from "../../../section/plane";
import { type Handle, handleAt, SectionHandle } from "../section-handle";

const center = [20, 12, 10] as const;
const section = standardSection("front", center);
if (!section) throw new Error("Missing front section");

test("a cut viewed head-on moves along the vertical screen direction", () => {
  const sight = sightOf({ angles: [-Math.PI / 2, 0], target: center, offset: [0, 0], scale: 10 }, [800, 600]);
  expect(handleAt(section, center, sight)).toEqual({ x: 400, y: 300, dx: 0, dy: 1, rate: -0.1 });
  expect(handleAt({ ...section, flipped: true }, center, sight)).toEqual({ x: 400, y: 300, dx: 0, dy: 1, rate: 0.1 });
});

test("the arrow follows the world direction when the cut is viewed obliquely", () => {
  const sight = sightOf({ angles: [0, Math.PI / 4], target: center, offset: [0, 0], scale: 10 }, [800, 600]);
  expect(handleAt(section, center, sight)).toMatchObject({ dx: -1, dy: 0, rate: -0.1 });
  expect(handleAt({ ...section, flipped: true }, center, sight)).toMatchObject({ dx: 1, dy: 0, rate: 0.1 });
});

afterEach(() => document.body.replaceChildren());

function arrow() {
  const steps: number[] = [];
  const handler = new SectionHandle({ move: (value) => steps.push(value), unit: () => 1 });
  const root = document.body.appendChild(document.createElement("div"));
  const handle: Handle = { x: 100, y: 100, dx: 1, dy: 0, rate: -0.5 };
  render(handler.render(handle, 12, 600, 400), root);
  const button = within(root).getByRole("button", { name: "Move section plane" });
  Object.assign(button, { setPointerCapture: () => undefined });
  const pointer = (type: string, clientX: number, pointerId = 1, buttonNumber = 0) =>
    button.dispatchEvent(new PointerEvent(type, { pointerId, button: buttonNumber, clientX, clientY: 100 }));
  return { root, handle, handler, steps, button, pointer };
}

const nextFrame = () => new Promise((done) => requestAnimationFrame(done));

test("the arrow applies the latest drag movement and cancels back to its starting distance", async () => {
  const { steps, pointer } = arrow();
  pointer("pointerdown", 100, 2, 2);
  pointer("pointermove", 110, 2);
  pointer("pointerdown", 100);
  pointer("pointermove", 104);
  pointer("pointermove", 108);
  pointer("pointermove", 100, 2);
  await nextFrame();
  expect(steps).toEqual([8]);
  pointer("pointercancel", 108);
  expect(steps).toEqual([8, 12]);
  pointer("lostpointercapture", 108);
  expect(steps).toEqual([8, 12]);
});

test("release applies the final position and keyboard nudges use the design unit", async () => {
  const { button, steps, pointer } = arrow();
  pointer("pointerdown", 100);
  pointer("pointermove", 104);
  pointer("pointerup", 110);
  await nextFrame();
  fireEvent.keyDown(button, { key: "a" });
  fireEvent.keyDown(button, { key: "ArrowUp" });
  fireEvent.keyDown(button, { key: "ArrowLeft", shiftKey: true });
  expect(steps).toEqual([7, 13, 2]);
});

test("a cut outside the viewport does not leave a focusable handle", () => {
  const { root, handle, handler } = arrow();
  render(handler.render({ ...handle, x: 601 }, 12, 600, 400), root);
  expect(within(root).queryByRole("button")).toBeNull();
});
