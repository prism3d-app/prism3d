import { digestOf, type Result } from "@prism3d/shared/cad/result";
import type { Design } from "../design/design";
import { writeDesign } from "../design/document";
import type { Files, PackageContent } from "../package/package";
import type { DesignSession, Snapshot, View } from "../session/session";
import type { Keeper } from "./keeper";

interface Before {
  /** The design has changes from before it was opened here. */
  readonly isChanged?: boolean | undefined;
  readonly result?: Result | undefined;
  readonly files?: Files | undefined;
}

const resultOf = (view: View, design: Design): Result => ({
  design: digestOf(new TextEncoder().encode(writeDesign(design))),
  bodies: view.bodies.map(({ id, drawing }) => ({ id, mesh: drawing.mesh })),
});

/**
 * Keeps the design as soon as it changes, and again with its shapes when they are built. Until then the last good shapes
 * go with it, which say which design they are of. Gives what a file of the design has in it now.
 */
export function followChanges(session: DesignSession, keeper: Keeper, { isChanged = false, result, files }: Before) {
  const given = files && { files };
  let last = result;
  let seen: Pick<Snapshot, "state" | "view" | "isBuilding"> = { ...session.snapshot, isBuilding: isChanged };
  const opened = seen.state.number;

  const content = (): PackageContent => ({ design: session.snapshot.state.design, result: last, ...given });
  const hasNews = ({ state, isBuilding }: Snapshot) => state !== seen.state || isBuilding !== seen.isBuilding;
  const look = () => {
    const now = session.snapshot;
    const { state, view } = now;
    // A view is published only while the design it was built from is the newest.
    if (view && view !== seen.view) last = resultOf(view, state.design);
    const isNew = hasNews(now) && (isChanged || state.number > opened);
    seen = now;
    if (isNew) keeper.keep(content());
  };

  session.subscribe(look);
  if (isChanged) keeper.keep(content());
  return content;
}
