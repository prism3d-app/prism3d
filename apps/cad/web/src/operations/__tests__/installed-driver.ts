import { runtimeFor } from "@prism3d/shared/runtime";
import type { OpenDesign } from "../../open/open-design";
import { openOperationFor } from "../open-operation";
import type { installedFixtures } from "./fixture";
import { openFixtureOperation, refreshCatalog } from "./point";

type Pack = ReturnType<typeof installedFixtures>;
type Work = keyof Pack["packages"];
type Entry = Pick<Pack["packages"][Work], "selection" | "json" | "source">;

export interface InstalledProof {
  readonly catalog: Pack["catalog"];
  readonly publicKey: string;
  readonly packages: Readonly<Record<Work, Entry>>;
}

function controls({ catalog, publicKey, packages }: InstalledProof) {
  const runtime = runtimeFor(document);
  const design = runtime.openWork.find(
    (session): session is OpenDesign => session.address === "/workspace/cad" && "operationRevision" in session,
  );
  if (!design) throw new Error("The installed CAD design is not open");
  const operation = openOperationFor(design);
  const purpose = new AbortController().signal;
  const grants = new AbortController();
  let activeCatalog = catalog;
  const state = () => {
    const current = operation.state;
    if (current.status !== "complete") return current;
    const { number, result } = current;
    return {
      status: "complete" as const,
      number,
      outputs: result.outputs.map(({ id, bytes, sha256 }) => ({ id, bytes, sha256 })),
    };
  };
  return {
    state,
    cancel: () => operation.cancel(),
    async run(work: Work, source?: readonly number[]) {
      const { selection, json, source: original } = packages[work];
      const { signal: lifetime } = grants;
      const bind = openFixtureOperation(selection, activeCatalog, publicKey, lifetime);
      await operation.start(runtime, purpose, () => ({ lifetime, bind }), json, [
        new Blob([Uint8Array.from(source ?? original)]),
      ]);
      return state();
    },
    async withdraw(next: Pack["catalog"]) {
      const result = await refreshCatalog(publicKey, next, grants.signal);
      if (result === null) activeCatalog = next;
      return result;
    },
    design: () => design.shown.state,
  };
}

let active: ReturnType<typeof controls> | undefined;

export function attach(proof: InstalledProof) {
  active = controls(proof);
}

export function driver() {
  if (!active) throw new Error("The installed CAD proof has not attached");
  return active;
}
