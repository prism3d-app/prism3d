import { type StandardView, VIEWS } from "./camera";

const KEY_ORBIT_PIXELS = 16;
const KEY_PAN_PIXELS = 24;
const ZOOM_STEP = 1.2;

const arrows: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

export interface NavigationActions {
  readonly orbit: (x: number, y: number) => void;
  readonly pan: (x: number, y: number) => void;
  readonly zoom: (factor: number) => void;
  readonly view: (view: StandardView) => void;
  readonly reset: () => void;
  readonly fit: () => void;
  readonly openViews: () => boolean;
}

function arrow(event: KeyboardEvent, actions: NavigationActions) {
  const direction = Object.hasOwn(arrows, event.key) ? arrows[event.key] : undefined;
  if (!direction) return false;
  const [x, y] = direction;
  if (event.shiftKey) actions.pan(x * KEY_PAN_PIXELS, y * KEY_PAN_PIXELS);
  else actions.orbit(x * KEY_ORBIT_PIXELS, y * KEY_ORBIT_PIXELS);
  return true;
}

export function keyboard(event: KeyboardEvent, actions: NavigationActions) {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return false;
  if (arrow(event, actions)) return true;
  const { key } = event;
  if (key === "+" || key === "=") actions.zoom(ZOOM_STEP);
  else if (key === "-") actions.zoom(1 / ZOOM_STEP);
  else if (key === "v") return actions.openViews();
  else if (key === "z") actions.fit();
  else if (key === "0") actions.reset();
  else {
    const view = /^[1-6]$/.test(key) && VIEWS[Number(key)];
    if (!view) return false;
    actions.view(view);
  }
  return true;
}

function usesWheelNotches({ deltaX, deltaY, deltaMode }: WheelEvent) {
  // Browsers expose pinch as Ctrl+wheel, but have no mouse-vs-trackpad flag. Line/page
  // units and common discrete pixel steps are wheel zoom; continuous pixel deltas pan.
  return deltaMode !== 0 || (deltaX === 0 && (deltaY % 100 === 0 || deltaY % 120 === 0));
}

export function wheel(event: WheelEvent, actions: NavigationActions) {
  const { deltaX, deltaY, deltaMode, ctrlKey } = event;
  if (ctrlKey || usesWheelNotches(event)) {
    const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 100 : 1);
    actions.zoom(Math.exp(-Math.max(-300, Math.min(300, pixels)) / (ctrlKey ? 100 : 500)));
  } else actions.pan(-deltaX, -deltaY);
}
