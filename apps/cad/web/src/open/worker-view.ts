import type { ReadPackage } from "../package/package";
import type { DesignSession, Snapshot } from "../session/session";
import type { Shown } from "./worker-messages";

type Ready = Extract<ReadPackage, { status: "ready" }>;
export type Saved = Pick<Shown, "view" | "unavailable">;

export const viewOf = ({ result, isCurrent }: Pick<Ready, "result" | "isCurrent">, number: number): Shown["view"] =>
  result && { number: isCurrent ? number : 0, bodies: result.bodies.map(({ id }) => id) };

export function shown({ view, ...rest }: Snapshot, saved: Saved): Shown {
  return { ...rest, ...saved, ...(view && { view: { number: view.number, bodies: view.bodies.map(({ id }) => id) } }) };
}

/** Settles when nothing is building. A design that is closed first is never built. */
export function built(session: DesignSession) {
  return new Promise<void>((resolve) => {
    const look = () => {
      if (session.snapshot.isBuilding) return;
      unsubscribe();
      resolve();
    };
    const unsubscribe = session.subscribe(look);
    look();
  });
}
