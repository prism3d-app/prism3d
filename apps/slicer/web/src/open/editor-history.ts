import type { PhysicalTargetSelection } from "../physical-target/selection";
import type { PrintSetup } from "../profiles/snapshot";
import { sameDraftParts } from "./draft-parts";
import type { EditorPlateId, Plate } from "./editor-document";
import { type GlobalProcess, sameValues } from "./editor-plan";
import { newPlate } from "./editor-plates";
import { sameFilaments } from "./part-filaments";
import { samePart } from "./part-placements";
import { readPhysicalTarget, samePhysicalTarget } from "./physical-target";
import type { Overrides } from "./plate-input";

export interface PlateChange {
  readonly after: readonly Plate[];
  readonly affected: readonly EditorPlateId[];
}

export interface EditorState {
  readonly plates: readonly Plate[];
  readonly physicalTarget: PhysicalTargetSelection | null;
  readonly printSetup: PrintSetup | undefined;
  readonly globalProcess: GlobalProcess;
  readonly draftProcess: Overrides["process"];
}

export interface DocumentSnapshot {
  readonly plates: readonly Plate[];
  readonly physicalTarget?: PhysicalTargetSelection;
  readonly printSetup?: PrintSetup;
  readonly globalProcess?: GlobalProcess;
  readonly draftProcess?: Overrides["process"];
  readonly nextPlate: number;
  readonly nextCopy: number;
}

export function restoredState(snapshot: DocumentSnapshot): EditorState {
  const { plates, physicalTarget, globalProcess = {}, draftProcess = {} } = snapshot;
  const printSetup = snapshot.printSetup && Object.freeze({ ...snapshot.printSetup });
  return {
    plates,
    physicalTarget: readPhysicalTarget(physicalTarget) ?? null,
    printSetup,
    globalProcess,
    draftProcess,
  };
}

export function snapshotOf(state: EditorState, nextPlate: number, nextCopy: number): DocumentSnapshot {
  const { plates, physicalTarget, globalProcess, draftProcess } = state;
  return structuredClone({
    nextPlate,
    nextCopy,
    plates,
    ...(physicalTarget && { physicalTarget }),
    ...(state.printSetup && { printSetup: state.printSetup }),
    ...(Object.keys(globalProcess).length && { globalProcess }),
    ...(Object.keys(draftProcess).length && { draftProcess }),
  });
}

interface Edit {
  readonly before: EditorState;
  readonly after: EditorState;
  readonly affected: readonly EditorPlateId[];
}

export const emptyEditorState: EditorState = {
  plates: [],
  physicalTarget: null,
  printSetup: undefined,
  globalProcess: {},
  draftProcess: {},
};
const HISTORY_LIMIT = 100;

/** The opened baseline is independent of bounded Undo and Redo. */
export class EditorHistory {
  #original = emptyEditorState;
  readonly #past: Edit[] = [];
  readonly #future: Edit[] = [];

  get baseline() {
    return this.#original;
  }

  open(imported: readonly { readonly number: number; readonly name: string | null }[], saved?: EditorState) {
    this.#original = saved ?? {
      ...emptyEditorState,
      plates: imported.map(({ number, name }, index) => ({
        ...newPlate(`plate${index + 1}`, name),
        sourceNumber: number,
      })),
    };
    return this.#original;
  }

  controls(available: boolean) {
    return { undo: available && this.#past.length > 0, redo: available && this.#future.length > 0 };
  }

  record(change: Edit) {
    this.#future.length = 0;
    this.#past.push(change);
    if (this.#past.length > HISTORY_LIMIT) this.#past.shift();
  }

  replay(direction: "undo" | "redo") {
    const [from, to] = direction === "undo" ? [this.#past, this.#future] : [this.#future, this.#past];
    const change = from.pop();
    if (!change) return;
    to.push(change);
    return { state: direction === "undo" ? change.before : change.after, affected: change.affected };
  }

  hasChanges({ plates, physicalTarget, printSetup, globalProcess, draftProcess }: EditorState) {
    const original = this.#original;
    return (
      !samePhysicalTarget(physicalTarget, original.physicalTarget) ||
      printSetup?.materialId !== original.printSetup?.materialId ||
      printSetup?.snapshot !== original.printSetup?.snapshot ||
      !sameGlobals(globalProcess, original.globalProcess) ||
      !sameValues(draftProcess, original.draftProcess) ||
      (plates !== original.plates &&
        (plates.length !== original.plates.length ||
          plates.some((plate, index) => !matchesOriginal(plate, original.plates[index]))))
    );
  }

  discard(previous: readonly Plate[]) {
    const affected = new Set([...previous, ...this.#original.plates].map(({ id }) => id));
    // Fresh memberships invalidate pending reads and rendered rows, even on an unchanged plate.
    const plates = this.#original.plates.map((plate) => ({ ...plate, membership: structuredClone(plate.membership) }));
    this.#original = { ...this.#original, plates };
    this.#clear();
    return { state: this.#original, affected };
  }

  close() {
    this.#original = emptyEditorState;
    this.#clear();
  }

  prepareCheckpoint(state: EditorState, changed: () => void) {
    return () => {
      this.#original = state;
      changed();
    };
  }

  #clear() {
    this.#past.length = 0;
    this.#future.length = 0;
  }
}

function sameGlobals(a: GlobalProcess, b: GlobalProcess) {
  if (a === b) return true;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(([id, values]) => Object.hasOwn(b, id) && sameValues(values, b[id]))
  );
}

function matchesOriginal(plate: Plate, original: Plate | undefined) {
  return (
    original?.id === plate.id &&
    original.sourceNumber === plate.sourceNumber &&
    original.name === plate.name &&
    original.locked === plate.locked &&
    sameLocks(original.lockedParts, plate.lockedParts) &&
    sameFilaments(original.filaments, plate.filaments) &&
    sameSettings(original, plate) &&
    sameMembership(plate.membership, original.membership)
  );
}

function sameSettings(a: Plate, b: Plate) {
  return (
    sameValues(a.draftProcess, b.draftProcess) && sameDraftParts(a.draftParts, b.draftParts) && samePlan(a.plan, b.plan)
  );
}

function sameMembership(a: Plate["membership"], b: Plate["membership"]) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sameLocks(a: Plate["lockedParts"], b: Plate["lockedParts"]) {
  return (
    a.length === b.length &&
    a.every((part, index) => {
      const candidate = b[index];
      return candidate !== undefined && samePart(part, candidate);
    })
  );
}

function samePlan(a: Plate["plan"], b: Plate["plan"]) {
  return a === b || JSON.stringify(a, withSettings) === JSON.stringify(b, withSettings);
}

function withSettings(_key: string, value: unknown) {
  return value instanceof Map ? Array.from(value) : value;
}
