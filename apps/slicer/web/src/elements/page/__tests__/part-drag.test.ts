import { expect, test } from "bun:test";
import { type BodyId, bodyId, type Vector } from "@prism3d/shared/viewport";
import { ViewportView } from "@prism3d/shared/viewport-view";
import { HOME, sightOf, standardView } from "../../../../../../../shared/web/src/viewport/camera";
import { IDENTITY } from "../../../../../../../shared/web/src/viewport/geometry";
import { PartDrag } from "../part-drag";

if (!customElements.get("viewport-view")) customElements.define("viewport-view", ViewportView);

function fixture() {
  const view = new ViewportView();
  const canvas = document.createElement("canvas");
  // No GL mount is needed to exercise the owner's event arbitration.
  view.append(canvas);
  const sight = sightOf(standardView(HOME, "top"), [800, 600]);
  Object.defineProperty(view, "sight", { value: sight });
  let captured = false;
  canvas.setPointerCapture = () => {
    captured = true;
  };
  canvas.hasPointerCapture = () => captured;
  canvas.releasePointerCapture = () => {
    captured = false;
  };
  let available = true;
  const part = bodyId("fixture");
  const picks: BodyId[] = [];
  const commits: Vector[] = [];
  const drag = new PartDrag(view, {
    hit: (_, [x]) => (x >= 50 ? part : undefined),
    select: (body) => {
      picks.push(body);
    },
    begin: () => ({
      current: () => available,
      preview: ([x, y, z]) => [IDENTITY[0], IDENTITY[1], IDENTITY[2], [x, y, z]],
      commit: (delta) => {
        commits.push(delta);
      },
    }),
    redraw: () => {},
  });
  const send = (type: string, x = 50, extra: PointerEventInit = {}) => {
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      isPrimary: true,
      pointerType: "mouse",
      pointerId: 1,
      ...extra,
    });
    canvas.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return {
    view,
    canvas,
    drag,
    picks,
    commits,
    send,
    captured: () => captured,
    stale: () => {
      available = false;
    },
  };
}

test("empty space and explicit pan stay with navigation; clicking a part selects without editing", () => {
  const f = fixture();
  try {
    expect(f.send("pointerdown", 4)).toBe(false);
    expect(f.send("pointerdown", 50, { shiftKey: true })).toBe(false);
    Object.defineProperty(f.view, "dragMode", { configurable: true, value: "pan" });
    expect(f.send("pointerdown")).toBe(false);
    Object.defineProperty(f.view, "dragMode", { value: "orbit" });
    expect(f.send("pointerdown")).toBe(true);
    expect(f.captured()).toBe(true);
    f.send("pointermove", 51);
    f.send("pointerup", 51);
    expect(f.picks).toEqual([bodyId("fixture")]);
    expect(f.commits).toEqual([]);
    expect(f.captured()).toBe(false);
  } finally {
    f.drag.dispose();
  }
});

test("a direct drag previews and commits once; Cancel, lost capture and stale geometry cannot commit", () => {
  const f = fixture();
  try {
    f.send("pointerdown");
    expect(f.canvas.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true }))).toBe(false);
    f.send("pointermove", 63, { pointerId: 2 });
    expect(f.drag.draft).toBeUndefined();
    f.send("pointermove", 65);
    expect(f.drag.draft).toBeDefined();
    f.send("pointerup", 70);
    expect(f.commits).toHaveLength(1);
    expect(f.picks).toEqual([]);
    expect(f.drag.draft).toBeUndefined();
    for (const type of ["pointercancel", "lostpointercapture"]) {
      f.send("pointerdown");
      f.send("pointermove", 65);
      f.send(type);
      f.send("pointerup", 70);
      expect(f.drag.draft).toBeUndefined();
    }
    f.send("pointerdown");
    f.send("pointermove", 65);
    expect(f.drag.cancel()).toBe(true);
    f.send("pointerup", 70);
    f.send("pointerdown");
    f.send("pointermove", 65);
    f.stale();
    f.send("pointerup", 70);
    expect(f.commits).toHaveLength(1);
  } finally {
    f.drag.dispose();
  }
});
