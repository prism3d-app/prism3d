import type { DesignSession } from "../session/session";
import { drawnBody, standaloneDrawing } from "./drawing";

/** Do not borrow either an in-flight layer or a last-good layer from a different design state. */
export function drawingAfterStep(session: DesignSession | undefined, seen: number, step: string) {
  if (!session) return undefined;
  const { state, view, isBuilding, stopped } = session.snapshot;
  if (isBuilding || stopped || view?.number !== seen || state.number !== seen) return undefined;
  const bodies = session.ask(seen, (builder) => builder.drawAfter(state.design, step));
  return bodies && standaloneDrawing(bodies.map(drawnBody));
}
