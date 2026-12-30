import type { Result } from "@prism3d/shared/cad/result";
import { EMPTY_DESIGN } from "../design/design";
import type { Engine } from "../engine/engine";
import type { Files, ReadPackage } from "../package/package";
import type { DesignSession, Snapshot } from "../session/session";
import type { Keeping, Shown } from "./worker-messages";

type Saved = Pick<Shown, "view" | "unavailable">;
export type Ready = Extract<ReadPackage, { status: "ready" }>;

/** What came with the design. */
export interface Given extends Keeping {
  readonly saved?: Saved;
  readonly result?: Result | undefined;
  readonly files?: Files;
  readonly engine?: Engine;
}

export const viewOf = ({ result, isCurrent }: Pick<Ready, "result" | "isCurrent">, number: number): Shown["view"] =>
  result && { number: isCurrent ? number : 0, bodies: result.bodies.map(({ id }) => id) };

export function shown({ view, ...rest }: Snapshot, saved: Saved): Shown {
  if (!view) return { ...rest, ...saved };
  const { number, bodies, sketchFrames } = view;
  return {
    ...rest,
    ...saved,
    view: { number, bodies: bodies.map(({ id }) => id) },
    ...(sketchFrames && { sketchFrames }),
  };
}

export function newer(read: Extract<ReadPackage, { status: "newer" }>, number: number): Shown {
  return {
    state: { number, design: EMPTY_DESIGN },
    canUndo: false,
    canRedo: false,
    isBuilding: false,
    isPaused: false,
    failures: new Map(),
    view: viewOf(read, number),
    unavailable: [],
  };
}

/** Settles when this revision is no longer building. A design that is closed first is never built. */
export function built(session: DesignSession, number: number) {
  return new Promise<void>((resolve) => {
    const look = () => {
      if (session.snapshot.isBuilding && session.snapshot.state.number === number) return;
      unsubscribe();
      resolve();
    };
    const unsubscribe = session.subscribe(look);
    look();
  });
}

/** Use the prepared engine on the first build, not on subsequent retries. */
export function beginWith(start: () => Promise<Engine>, engine: Engine | undefined) {
  return () => {
    const first = engine;
    engine = undefined;
    return first ? Promise.resolve(first) : start();
  };
}
