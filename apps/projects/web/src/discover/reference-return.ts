import type { LitElement } from "lit";
import { type ReturnPoint, restoreReturnFocus } from "../screen/navigation";

interface DiscoverScreen extends HTMLElement {
  parkForReference(point: ReturnPoint): (() => boolean) | undefined;
}

// The page places Discover by its publication; it doesn't import the element.
export function discoverScreen(screen: HTMLElement | undefined): screen is DiscoverScreen {
  return (
    screen?.localName === "projects-discover" &&
    "parkForReference" in screen &&
    typeof screen.parkForReference === "function"
  );
}

/** Restore only when the invoking link is back and its dialog, if any, is open. */
export class ReferenceReturn {
  point: ReturnPoint | undefined;

  constructor(private readonly host: LitElement) {}

  restore(ready: boolean) {
    const { point } = this;
    if (!point || !ready) return;
    this.point = undefined;
    restoreReturnFocus(this.host, point);
  }
}
