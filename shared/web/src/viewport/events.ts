import type { Camera } from "./camera";

/** Where a pointer is, in CSS pixels from the left and top of the canvas. */
export interface ViewportPoint {
  readonly x: number;
  readonly y: number;
  readonly pointer: "mouse" | "pen" | "touch";
}

/** The primary button was pressed and let go without a drag. */
export interface ViewportClick extends ViewportPoint {
  readonly isShift: boolean;
  /** 2 for the second of a double-click. */
  readonly count: number;
}

/** Drag endpoints in gesture order, with the same coordinate space as clicks. */
export interface ViewportBox {
  readonly from: ViewportPoint;
  readonly to: ViewportPoint;
  readonly done: boolean;
}

declare global {
  interface HTMLElementEventMap {
    /** The current camera after navigation or fitting, also sent on mount. */
    "viewport-camera": CustomEvent<Camera>;
    /** True while the camera moves. */
    "viewport-motion": CustomEvent<boolean>;
    "viewport-point": CustomEvent<ViewportPoint | undefined>;
    "viewport-click": CustomEvent<ViewportClick>;
    /** Undefined when the box gesture is canceled. */
    "viewport-box": CustomEvent<ViewportBox | undefined>;
    /** Prevent default when the owner handles the request instead of the browser. */
    "viewport-context": CustomEvent<ViewportPoint>;
  }
}

export interface ViewportInputEvents {
  readonly moving: (active: boolean) => void;
  /** Undefined when nothing is pointed at: the pointer left, or it drags. */
  readonly point: (at: ViewportPoint | undefined) => void;
  readonly click: (click: ViewportClick) => void;
  readonly box: (box: ViewportBox | undefined) => void;
  /** Return true if the owner handled the menu request. */
  readonly context: (at: ViewportPoint) => boolean;
}

export function viewportInputEvents(target: HTMLElement): ViewportInputEvents {
  return {
    moving: (detail) => target.dispatchEvent(new CustomEvent("viewport-motion", { bubbles: true, detail })),
    point: (detail) => target.dispatchEvent(new CustomEvent("viewport-point", { bubbles: true, detail })),
    click: (detail) => target.dispatchEvent(new CustomEvent("viewport-click", { bubbles: true, detail })),
    box: (detail) => {
      const event = new CustomEvent("viewport-box", { bubbles: true, detail });
      // CustomEventInit converts an undefined detail to null, but cancellation is undefined in this contract.
      if (detail === undefined) Object.defineProperty(event, "detail", { value: undefined });
      target.dispatchEvent(event);
    },
    context: (detail) =>
      !target.dispatchEvent(new CustomEvent("viewport-context", { bubbles: true, cancelable: true, detail })),
  };
}
