import { inside } from "./extrude-geometry";
import type { Corner } from "./sketch-input";
import type { Sheet } from "./sketch-sheet";

type Bounds = Pick<DOMRect, "left" | "top" | "width" | "height">;

function sheetPosition(
  { left, top, width, height }: Bounds,
  [x, y, w, h]: Sheet["area"],
  clientX: number,
  clientY: number,
): { readonly point: Corner; readonly scale: number } | undefined {
  const scale = Math.min(width / w, height / h);
  if (!(scale > 0)) return undefined;
  const u = (clientX - left - (width - w * scale) / 2) / scale;
  const v = (clientY - top - (height - h * scale) / 2) / scale;
  if (u < 0 || u > w || v < 0 || v > h) return undefined;
  return { point: [x + u, -(y + v)], scale };
}

export function pointOnSheet(rect: Bounds, area: Sheet["area"], x: number, y: number) {
  return sheetPosition(rect, area, x, y)?.point;
}

// Lit updates the event handlers during a drag, but the SVG holding capture stays the same.
const starts = new WeakMap<Element, { readonly id: number; readonly point: Corner }>();

const primaryPress = ({ isPrimary, button }: PointerEvent) => isPrimary && button === 0;

export function sheetPointer({ area, shape, rectangle, sizeOnRelease, click, move }: Sheet) {
  const from = ({ currentTarget, clientX, clientY }: MouseEvent) =>
    currentTarget instanceof Element
      ? sheetPosition(currentTarget.getBoundingClientRect(), area, clientX, clientY)
      : undefined;
  const pick = (event: MouseEvent) => {
    const position = from(event);
    if (position) click(position.point, position.scale, event.shiftKey);
  };

  function dragStart(event: PointerEvent) {
    if (!rectangle?.drag || shape?.shape !== "rectangle") return undefined;
    const position = from(event);
    return position && inside(shape, position.point, position.scale) ? position.point : undefined;
  }

  function capture(event: PointerEvent) {
    const { currentTarget, pointerId } = event;
    if (!primaryPress(event) || !(currentTarget instanceof Element) || starts.has(currentTarget)) return;
    if (sizeOnRelease) {
      currentTarget.setPointerCapture(pointerId);
    } else {
      const point = dragStart(event);
      if (!point) return;
      currentTarget.setPointerCapture(pointerId);
      starts.set(currentTarget, { id: pointerId, point });
    }
  }

  function drag({ currentTarget, pointerId }: PointerEvent, point: Corner | undefined, done: boolean) {
    if (!(currentTarget instanceof Element)) return false;
    const start = starts.get(currentTarget);
    if (!start) return false;
    if (start.id !== pointerId) return true;
    if (done || !point) starts.delete(currentTarget);
    const [x, y] = start.point;
    rectangle?.drag?.(point && [point[0] - x, point[1] - y], done || !point);
    return true;
  }

  return {
    pick,
    capture,
    release(event: PointerEvent) {
      if (sizeOnRelease && primaryPress(event)) pick(event);
      else drag(event, from(event)?.point, true);
    },
    hover(event: PointerEvent) {
      const point = from(event)?.point;
      if (!drag(event, point, false)) move(point);
    },
    leave(event: PointerEvent) {
      if (!drag(event, undefined, true)) move(undefined);
    },
    cancel: (event: PointerEvent) => drag(event, undefined, true),
  };
}
